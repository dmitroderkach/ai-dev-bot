# The worker on Hetzner

`worker_backend = "hetzner"` runs the dev worker on an on-demand Hetzner Cloud server per run instead of an ECS Fargate task. It is a per-project choice (the default `ecs` has none of this), for a worker that runs long: 30 hours a week and more, where Fargate of the same size costs several times as much. The worker is the same (image, entry point, environment, secrets, session); what changes is where it runs, how it gets AWS credentials, and how its server comes and goes. How the worker itself works: [DEV_WORKER.md](DEV_WORKER.md); setting a project up: [SETUP.md](SETUP.md), "Optional: the worker on Hetzner"; the live-check stack of this repository: [terraform/hetzner-test/README.md](../terraform/hetzner-test/README.md).

![The worker on Hetzner](images/hetzner-worker.png)

Source: [images/hetzner-worker.html](images/hetzner-worker.html) (rendered with Playwright, 2× scale).

## Architecture

- **dev-bot** (the Lambda, `modules/stack/lambda/hetzner_worker.py`, wired in `dev_bot.py`) creates, shuts down and deletes the servers through the Hetzner Cloud API with the token of the secret `<project>-hetzner`. It is the only component that talks to Hetzner. Everything else of dev-bot (routing, `/up`, hand-overs, buttons, the watchdog, candidate mode, pending starts) sees the run's server through the same task-shaped views as an ECS task.
- **The server**: Hetzner's `docker-ce` app image (Ubuntu 24.04 with Docker), `hetzner_server_type` (CPX42: 8 shared AMD vCPUs, 16 GB) in the first of `hetzner_locations` (nbg1, fsn1, hel1) with room for it, the project's Cloud Firewall with no inbound rule, labels `dev-worker=<prefix>` and `run=<run id>`. No snapshot: the worker image is pulled from ECR at each start, always the latest.
- **On the server**: cloud-init (rendered per run by `modules/stack/lambda/hetzner_cloud_init.py`) blocks the metadata service, then the bootstrap (`modules/stack/lambda/hetzner_host.py`, root) runs two containers on a bridge network: the **credentials sidecar** (`aws_signing_helper serve` with the worker certificate) and the **worker** on the sidecar's network namespace.
- **What stays in AWS**: the fast lane, the gate (dev-ops, tf-plan, tf-apply, image builds, github-gate, template-apply), the state bucket, the worker's queue, the secrets, the image repository, the logs and the alarms. The worker's environment and secrets come from its ECS task definition (the candidate one in candidate mode), which stays the one place of its configuration on both backends.

## IAM Roles Anywhere

No long-lived AWS key leaves AWS. The server authenticates with X.509 certificates of the project's own CA (`modules/stack/hetzner_worker.tf`).

- **The CA**: the owner makes it once (`openssl`, EC P-256, ten years; [SETUP.md](SETUP.md)). Its certificate is public: the module input `hetzner_ca_certificate`. Its private key is only in the secret `<project>-hetzner` (`ca_private_key`, with `hcloud_token`), which only dev-bot reads: the project's permissions boundary denies every role under it anything but reads of the secret's metadata, the worker's roles deny every secret value but the budget e-mail, and no other role is given it. Terraform reads only the secret's metadata, so the key is never in Terraform state. No AWS Private CA (about $400 a month).
- **The trust anchor** `<prefix>-dev-worker` is the CA's certificate. dev-bot reads the certificate back from it (not from the secret) and refuses to issue when the secret's key is not that certificate's.
- **The profile** `<prefix>-dev-worker` names two roles, both under gate-boundary, with one-hour sessions:
  - `<prefix>-dev-worker-host-role`: the ECS execution role's rights (pull the worker's image, write its log group, read the two secrets of the task definition, count the messages of the worker's queue). Trusts certificates with the subject `<prefix>-host-*`.
  - `<prefix>-dev-worker-hetzner-role`: the ECS task role's rights (the same policy document). Trusts certificates with the subject `<prefix>-worker-*`.
  - Each trusts only this trust anchor (`aws:SourceArn`) and only its own subjects (`aws:PrincipalTag/x509Subject/CN`): the worker's certificate never gets the host's rights.
- **Two certificates per run**, issued by dev-bot at the start: `CN=<prefix>-host-<run id>` and `CN=<prefix>-worker-<run id>` (the run id: 16 random hex digits), each with a new EC P-256 key, valid from five minutes before the run's claim to `hetzner_max_run_hours` (72 by default, at most 168) plus an hour after it. They are never renewed: a run does not outlive its maximum. Their serials are in the run record; the AWS session of a certificate is named after its serial.
- **Sessions**: `aws_signing_helper` (pinned version and sha256) turns a certificate into one-hour STS sessions and renews them as long as the certificate is valid: `credential_process` for the Docker daemon (the `awslogs` driver) and the bootstrap's own calls (image login, secrets, the queue count), `serve` (an IMDSv2-compatible endpoint on `127.0.0.1:9911`) in the sidecar for the worker. The worker's AWS SDK and CLI, and Claude Code's commands, find it through `AWS_EC2_METADATA_SERVICE_ENDPOINT`, as they find the task role on ECS.
- **Revocation**: when a run ends dev-bot adds its two certificates to the trust anchor's CRL (`<prefix>-dev-worker`, imported on the first end, its id in `hetzner/revoked.json` of the ops bucket; certificates past their expiry are dropped from it). Best effort: a certificate's expiry is the backstop.
- **The boundaries**: Roles Anywhere's ARNs carry ids, not names, so gate-boundary allows it only on resources with the project's `Project` tag and on creates that carry it; the project's boundary (tf-apply) allows none of it. Only the owner's local apply and template-apply change who may get the worker's credentials.

**A stolen key**, and what it gives:

- The **worker key** (only in the sidecar's container, readable by its user `nobody`): sessions of the worker role, the rights the worker and Claude Code have anyway (the state bucket, the worker's queue, Transcribe, reads of the project, dev-ops requests). Never the gate, the Hetzner secret or the CA's key, and nothing outside the project. Until the run ends (the CRL); a session already given lasts its hour at most. Without the CRL, until the certificate expires (the run's maximum plus an hour).
- The **host key** (root only on the server): the image, the worker's log group, the two secrets of the task definition (the worker's own: the Claude token, the bot token, the worker App's key, the webhook secret, which the worker process holds in its environment on ECS too), the queue's message count. The same limits in time.
- Neither key can create servers, issue certificates or read the Hetzner secret: those are dev-bot's alone.

## The metadata block and the bridge network

Hetzner's metadata service (`169.254.169.254`) serves a server's user data to whatever asks, and the user data holds the run's private keys. So it is blocked first thing: cloud-init's `bootcmd`, which runs before any other module, drops the address for forwarded traffic (every container on a bridge network: `raw PREROUTING`, ahead of Docker's own chains) and for every host process but root's (`OUTPUT`, an owner match), and makes the keys' directory root-only before `write_files` fills it. The bootstrap then removes cloud-init's copies of the user data, locks the root password and turns SSH off.

A root process in the host's network namespace still passes the block (the spike of 2026-12-13 showed it for a root `--network host` container). So no container of the server ever runs there: every `docker run` of the bootstrap is checked (`command_isolated`: no host namespace, no `--privileged`, `--cap-add` or Docker socket, exactly the network it must have), the start refuses any container on the host network, and the block is probed from a non-root host user, from a root container on the bridge and from a root container on the sidecar's network. A failed check powers the server off before the worker starts; dev-bot then reports a failed start.

## The server's lifecycle

One run at a time, decided from one snapshot: the project's servers (by the label), then the run record (`hetzner/run.json` in the ops bucket, which only gate roles write), then the worker's progress record. Every change of the run record is a conditional write over the version read, made before the action it allows, so an action and its line in the chat happen once. The race audit and its tests: [DEV_WORKER.md](DEV_WORKER.md), "The worker on Hetzner: the lifecycle".

1. **Create**: the run is claimed (only when no run starts or stops and every server of the project is off), then the certificates, the user data and the server.
2. **Bootstrap and ready**: the live check measured the bootstrap at 35–49 s, the image pull at 25–38 s, about 2 minutes from `/up` to `🛠 The worker is ready`.
3. **Parked**: the worker's idle stop and `/down` (through its queue) end the worker as on ECS (Claude Code stopped, the final save, the chat line, `stopped` as its last record), and its server stays, asleep, for the rest of the billed hour. A message or `/up` meanwhile wakes the worker on the same server in seconds. The stop line and the pinned status say until when.
4. **The billed-hour edge**: Hetzner bills every started hour from the server's creation, and a powered-off server costs the same as a running one: only the deletion ends the bill. So the park ends `PARK_LEAD_SECONDS` (6 minutes) before the end of the hour (the edge: `created + (floor((now − created) / 1 h) + 1) · 1 h`, from the Hetzner API's `created`), the server powers off and the minute tick deletes it. The chain after the park's end, with measured numbers: the poweroff (~10–20 s), the tick (up to 60 s, plus a Lambda start), the delete call (seconds; the live `/down` took 32 s from the stop to the deletion), clock skew (NTP, well under a second). The 6 minutes hold it twice. **The backstop**: dev-bot deletes a parked server itself 3 minutes before the edge, whatever the server does. Messages in the park's last minute take the stopping path (a new run once the server is gone).
5. **The maximum run**: at `hetzner_max_run_hours` minus 10 minutes dev-bot shuts the run down for good (SIGTERM, the worker saves, no park); the next message starts a new run that continues the session.
6. **Clean-up and 🔴**: the minute tick deletes a server that is off, one whose heartbeat is missing (15 minutes), whose worker never started (15 minutes), whose stop took longer than 6 minutes, one deleted outside the bot, and one that is not the current run's; each unexpected end is one `🔴` line, like an unexpected ECS stop (a forced power-off, a crash, a failed bootstrap).

## Logs

The Docker `awslogs` driver, with the host certificate's sessions, writes into the worker's own log group `/ecs/<prefix>-dev-worker`, so the alarms, the on-call and dev-ops read them as on ECS. Streams per run: `hetzner/<run id>/dev-worker` (the worker), `hetzner/<run id>/credentials` (the sidecar), `hetzner/<run id>/host` (the bootstrap's own lines: the metadata checks, the image pull and its time, each park and wake, the exits).

## Costs

- CPX42 ≈ €0.10 an hour (€0.0953 in hel1, ≈ €0.112 in nbg1), IPv4 included, per started hour (the park keeps a stopped worker's server for the hour already paid, and dev-bot deletes it before the next one starts).
- About $0.06 of AWS data transfer per start (the image, ~0.7 GB); the secret ≈ $0.40 a month.
- 30 hours a week ≈ €3–3.5, against ≈ $13.6 for Fargate of the same size (8 vCPU / 16 GB) or ≈ $3.4 for the default 2 vCPU / 4 GB task.

## The owner's setup

[SETUP.md](SETUP.md), "Optional: the worker on Hetzner": a Hetzner Cloud project and its API token, the CA, the secret, the inputs, the local apply (a gate change). The same steps for a throwaway stack of this repository, with the live check and the destroy: [terraform/hetzner-test/README.md](../terraform/hetzner-test/README.md).
