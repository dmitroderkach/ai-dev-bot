"""dev-bot's Hetzner backend (worker_backend = "hetzner"; docs/DEV_WORKER.md, "Backends"): the Hetzner Cloud API, the
run's certificates and the CRL, and the decisions of the run's lifecycle. dev_bot.py wires them to its records, its
chat lines and its ECS-shaped views of the worker.

One run at a time, decided from one snapshot: the project's servers (listed by the label `dev-worker=<prefix>`), THEN
the run record (the ops bucket, `hetzner/run.json`: only gate roles write there, never the worker), THEN the worker's
progress record. A server is created only after its run was claimed by a conditional write of the run record, so a
server listed first always belongs to the record read after it or to an ended one. Every change of the record is a
conditional write over the version read (StateConflict: another actor changed it meanwhile; nothing is done, the next
look decides again), and the change comes before the action it allows (a deletion, a chat line), so an action and its
report happen once.

- start: claim (a new run id, state `starting`), certificates, user data, the server; its id merged into the record.
- /down: state `stopping` first, then Hetzner's shutdown (ACPI: the unit stops the worker with SIGTERM, it saves).
- the minute tick (plan_tick): a server that is off is deleted (a stopped server is still billed) and the run ended;
  so is one without a fresh heartbeat, one that outlived the maximum, one whose stop took too long, and one that is
  not the current run's; each unexpected end is one 🔴 line, as an unexpected ECS stop.

Standard library, plus `cryptography` (the Lambda layer) for the certificates.
"""

import datetime
import json
import os
import secrets as token_bytes
import urllib.error
import urllib.parse
import urllib.request

API_URL = "https://api.hetzner.cloud/v1"
API_TIMEOUT_SECONDS = 10
API_PAGE_SIZE = 50
API_MAX_PAGES = 10
# Hetzner's error codes of a location without room for the server type: the next location is tried
FALLBACK_CODES = {"resource_unavailable", "placement_error", "server_type_unavailable", "unavailable"}
# The label every server and the firewall of this project carry, and the run's own
PROJECT_LABEL = "dev-worker"
RUN_LABEL = "run"
RUN_KEY = "hetzner/run.json"
REVOKED_KEY = "hetzner/revoked.json"
# 64 random bits: the run id in the certificates' subjects (CN at most 64 characters) and the server's name
RUN_ID_BYTES = 8

# Server statuses (Hetzner Cloud API): up or getting there; going down; down
UP_STATUSES = {"initializing", "starting", "running", "migrating", "rebuilding", "unknown"}
STOPPING_STATUSES = {"stopping", "deleting"}

MINUTE = 60
# A claimed run whose server never showed up (the start died between the claim and the create)
CREATE_GRACE_SECONDS = 3 * MINUTE
# No progress record of the run this long after its claim: the worker never started (the bootstrap takes ~2-3 min)
START_STALE_SECONDS = 15 * MINUTE
# The worker's heartbeat is every 5 minutes (scripts/dev-worker/src/utils/state/ProgressRecord.ts RUNNING_STALE_MS)
HEARTBEAT_STALE_SECONDS = 15 * MINUTE
# The parked server (docs/DEV_WORKER.md, "Parked on its server"). Hetzner bills every started hour from the server's
# creation (the API's `created`): a worker that stopped by itself or on /down leaves its server up, asleep, until
# PARK_LEAD_SECONDS before the end of the billed hour it stopped in (hetzner_host.park_until, the same constants), and
# a message meanwhile wakes it there. The chain after the park's end, budgeted to end before the hour does: the
# server's poweroff (~10-20 s), the minute tick (up to 60 s, plus a Lambda start), the delete call (seconds; the live
# /down took 32 s from the stop to the deletion), clock skew (NTP: well under a second; the park counts from the run's
# claim, a moment before `created`: it ends early, never late). dev-bot stops routing to a parked worker
# PARK_ROUTE_MARGIN_SECONDS before the park's end (a later message takes the stopping path: a new run once the server
# is gone), and deletes a parked server itself PARK_BACKSTOP_SECONDS before the hour's end whatever the server does
BILLING_HOUR_SECONDS = 3600
PARK_LEAD_SECONDS = 6 * MINUTE
# Recovery on the same server (docs/HETZNER_WORKER.md, "Recovery on the same server"): a server of the current run that
# is unhealthy (off without its worker's stop: a power-off, a crash, Hetzner's maintenance, a failed bootstrap; up but
# with no worker start within START_STALE_SECONDS or no heartbeat for HEARTBEAT_STALE_SECONDS) is never deleted inside
# its billed hour: the hour is paid, and the trouble may pass. dev-bot powers it on (off) or resets it (up), and the
# bootstrap and the worker start again there. At most MAX_RECOVERY_ATTEMPTS per run, the next one RETRY_BACKOFF_SECONDS
# · 2^(attempts − 1) after an attempt that left the server off, or RECOVERY_WAIT_SECONDS after one whose worker did
# not come back (its own progress record after the attempt). Then one more 🔴; the server stays, and a message or /up
# before the backstop tries again on it. The backstop wins over any attempt: PARK_BACKSTOP_SECONDS before the edge the
# server is deleted, and the next message starts a new run
MAX_RECOVERY_ATTEMPTS = 3
# Held off (docs/HETZNER_WORKER.md, "Held off to the backstop"): a server of the current run is never deleted inside its
# billed hour, only at its backstop (or when it is gone already). A parked server powered off from outside, a /down
# before the worker started, a /down or maximum stop the worker did not finish: the server is (powered) off and held,
# and a message or /up powers it on again (a wake, not a recovery attempt; one that fails takes the recovery path). The
# fields of the stop that held it are cleared, so none of them acts on the woken worker
STOP_FIELDS = ("downRequestedAt", "stopRequestedAt", "shutdownSentAt", "stopReason")
POWEROFF_RESEND_SECONDS = MINUTE
RETRY_BACKOFF_SECONDS = 3 * MINUTE
RECOVERY_WAIT_SECONDS = 10 * MINUTE
PARK_ROUTE_MARGIN_SECONDS = MINUTE
PARK_BACKSTOP_SECONDS = 3 * MINUTE
# A requested stop: the worker has its 120 s to save, the server then powers off
STOP_GRACE_SECONDS = 6 * MINUTE
# A shutdown request not followed yet (sent while the server was still booting): sent again
SHUTDOWN_RESEND_SECONDS = MINUTE
# The run is shut down this long before its maximum, so it saves before the certificates' end
# The certificates outlive the run's maximum by this much (the shutdown and the deletion fit in it)
CERTIFICATE_MARGIN_SECONDS = 60 * MINUTE
CERTIFICATE_BACKDATE_SECONDS = 5 * MINUTE


class HetznerError(Exception):
    def __init__(self, message, *, status=None, code=""):
        super().__init__(message)
        self.status = status
        self.code = code


class HetznerApi:
    """The Hetzner Cloud API with the project's token (the secret `<project>-hetzner`); one call per method, no
    retries: the caller decides again on its next look."""

    def __init__(self, token, opener=None):
        self.token = token
        self.opener = opener or urllib.request.urlopen

    def request(self, method, path, body=None, query=None):
        url = f"{API_URL}{path}" + (f"?{urllib.parse.urlencode(query)}" if query else "")
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self.opener(request, timeout=API_TIMEOUT_SECONDS) as response:
                payload = response.read()
        except urllib.error.HTTPError as error:
            try:
                detail = json.loads(error.read() or b"{}").get("error") or {}
            except ValueError:
                detail = {}
            raise HetznerError(
                f"Hetzner {method} {path}: HTTP {error.code} {detail.get('code', '')}: {str(detail.get('message', ''))[:300]}",
                status=error.code,
                code=str(detail.get("code") or ""),
            ) from error
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            raise HetznerError(f"Hetzner {method} {path}: {error}") from error
        return json.loads(payload) if payload else {}

    def servers(self, name_prefix):
        """This project's servers: [{id, name, status, created (unix seconds), run}]."""
        found = []
        for page in range(1, API_MAX_PAGES + 1):
            answer = self.request(
                "GET",
                "/servers",
                query={"label_selector": f"{PROJECT_LABEL}={name_prefix}", "per_page": API_PAGE_SIZE, "page": page},
            )
            found += [server_view(server) for server in answer.get("servers") or []]
            if not ((answer.get("meta") or {}).get("pagination") or {}).get("next_page"):
                break
        return found

    def firewall(self, name_prefix):
        """The project's Cloud Firewall with no inbound rule (created once): its id."""
        listed = self.request("GET", "/firewalls", query={"label_selector": f"{PROJECT_LABEL}={name_prefix}"})
        for firewall in listed.get("firewalls") or []:
            return firewall["id"]
        created = self.request(
            "POST",
            "/firewalls",
            {"name": f"{name_prefix}-dev-worker", "labels": {PROJECT_LABEL: name_prefix}, "rules": []},
        )
        return created["firewall"]["id"]

    def create_server(self, body, locations):
        """The server in the first location that has room for it: (server view, location)."""
        last = None
        for location in locations:
            try:
                answer = self.request("POST", "/servers", {**body, "location": location})
                return server_view(answer["server"]), location
            except HetznerError as error:
                if error.code not in FALLBACK_CODES and not (error.status or 0) >= 500:
                    raise
                print(f"hetzner: no {body.get('server_type')} in {location}: {error}")
                last = error
        raise last or HetznerError("no location to try")

    def poweron(self, server_id):
        """Power a server that is off on again (the same disk, the same run: its unit starts the worker at boot)."""
        self.request("POST", f"/servers/{int(server_id)}/actions/poweron")

    def poweroff(self, server_id):
        """A hard power-off (held off: nothing of the worker to save); a server that is gone is fine."""
        try:
            self.request("POST", f"/servers/{int(server_id)}/actions/poweroff")
        except HetznerError as error:
            if error.status != 404:
                raise

    def reset(self, server_id):
        """A hard reset of a server that is up but whose worker does not come up or answer (the bootstrap runs at
        every boot)."""
        self.request("POST", f"/servers/{int(server_id)}/actions/reset")

    def shutdown(self, server_id):
        """ACPI shutdown (the worker's unit stops it with SIGTERM); a server that is gone is fine."""
        try:
            self.request("POST", f"/servers/{int(server_id)}/actions/shutdown")
        except HetznerError as error:
            if error.status != 404:
                raise

    def delete(self, server_id):
        try:
            self.request("DELETE", f"/servers/{int(server_id)}")
        except HetznerError as error:
            if error.status != 404:
                raise


def parse_time(value):
    try:
        moment = datetime.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment.timestamp() if moment.tzinfo else None


def server_view(server):
    labels = server.get("labels") or {}
    return {
        "id": server.get("id"),
        "name": server.get("name"),
        "status": str(server.get("status") or "unknown"),
        "created": parse_time(server.get("created")) or 0,
        "run": labels.get(RUN_LABEL, ""),
    }


def new_run_id():
    return token_bytes.token_hex(RUN_ID_BYTES)


# ------------------------------------------------------------------------------------------------ certificates


def certificate_subject(name_prefix, role, run_id):
    """The CN of a run's certificate: the role's trust (hetzner_worker.tf) matches `<prefix>-<role>-*`."""
    cn = f"{name_prefix}-{role}-{run_id}"
    if len(cn) > 64:
        raise ValueError(f"certificate subject {cn!r} is longer than 64 characters (a shorter project name)")
    return cn


def load_ca(ca_certificate_pem, ca_key_pem):
    """The CA's certificate (the trust anchor's) and its key (the secret's); the key must be the certificate's."""
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization

    certificate = x509.load_pem_x509_certificate(ca_certificate_pem.encode())
    key = serialization.load_pem_private_key(ca_key_pem.encode(), password=None)
    fingerprint = serialization.PublicFormat.SubjectPublicKeyInfo
    if key.public_key().public_bytes(serialization.Encoding.DER, fingerprint) != certificate.public_key().public_bytes(
        serialization.Encoding.DER, fingerprint
    ):
        raise ValueError("the CA key of the Hetzner secret is not the trust anchor's certificate's key")
    return certificate, key


def issue_certificate(ca, cn, not_after):
    """A new EC P-256 key and its end-entity certificate (Roles Anywhere's requirements: X.509 v3, not a CA, digital
    signature, SHA-256) valid until `not_after` (unix seconds): (certificate PEM, key PEM, serial)."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    ca_certificate, ca_key = ca
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    serial = x509.random_serial_number()
    certificate = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)]))
        .issuer_name(ca_certificate.subject)
        .public_key(key.public_key())
        .serial_number(serial)
        .not_valid_before(now - datetime.timedelta(seconds=CERTIFICATE_BACKDATE_SECONDS))
        .not_valid_after(datetime.datetime.fromtimestamp(not_after, datetime.timezone.utc))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CLIENT_AUTH]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_certificate.public_key()), critical=False
        )
        .sign(ca_key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    return certificate.public_bytes(serialization.Encoding.PEM).decode(), key_pem, format(serial, "x")


def revocation_list(ca, entries, now):
    """The CRL (PEM) of the revoked certificates still valid (`entries`: [{serial, until}]), signed by the CA."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization

    ca_certificate, ca_key = ca
    moment = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
    until = max([entry["until"] for entry in entries] + [now]) + CERTIFICATE_MARGIN_SECONDS
    builder = (
        x509.CertificateRevocationListBuilder()
        .issuer_name(ca_certificate.subject)
        .last_update(moment)
        .next_update(datetime.datetime.fromtimestamp(until, datetime.timezone.utc))
    )
    for entry in entries:
        builder = builder.add_revoked_certificate(
            x509.RevokedCertificateBuilder()
            .serial_number(int(entry["serial"], 16))
            .revocation_date(datetime.datetime.fromtimestamp(entry.get("at", now), datetime.timezone.utc))
            .build()
        )
    return builder.sign(ca_key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM)


# An ended run's certificates wait in its record (`revoke`) until the CRL holds them: every tick tries again, and after
# REVOKE_REPORT_AFTER failed tries one 🔴 says so (they expire on their own at the run's maximum plus an hour)
REVOKE_REPORT_AFTER = 3


def to_revoke(run):
    """The certificates to revoke when `run` ends: its own, after any carried over from the run before it."""
    pending = list(run.get("revoke") or [])
    known = {entry["serial"] for entry in pending}
    until = run.get("certificatesUntil", 0)
    return pending + [{"serial": s, "until": until} for s in run.get("serials") or [] if s not in known]


def revoked_entries(record, pending, now):
    """The CRL's entries: the record's still valid ones, with `pending` ([{serial, until}]) added."""
    entries = [entry for entry in (record or {}).get("entries") or [] if entry.get("until", 0) > now]
    known = {entry["serial"] for entry in entries}
    for item in pending:
        if item["serial"] not in known and item.get("until", 0) > now:
            entries.append({"serial": item["serial"], "until": item["until"], "at": now})
    return entries


# ------------------------------------------------------------------------------------------------ decisions


def worker_progress(progress, run):
    """(state, updated) of the worker's own progress record in this run, or (None, None): the record must be written
    after the run's claim and by the worker (dev-bot's own write carries `startingRun`)."""
    if not isinstance(progress, dict) or not run or progress.get("startingRun"):
        return None, None
    updated = parse_time(progress.get("updatedAt"))
    if updated is None or updated < run.get("createdAt", 0):
        return None, None
    return progress.get("worker"), updated


def down_done(run, progress):
    """True when the run notes a /down (`downRequestedAt`, set only while its worker started or ran) and the worker has
    stopped since in this run: the request is done and must be cleared (without_down) before the worker is woken again
    on its parked server, or the woken worker would be shut down as one that ignored the /down."""
    if not run or not run.get("downRequestedAt"):
        return False
    state, _updated = worker_progress(progress, run)
    return state == "stopped"


def without_down(run):
    return {key: value for key, value in run.items() if key != "downRequestedAt"}


def active(run):
    return bool(run) and run.get("state") in ("starting", "stopping")


def run_servers(servers, run):
    return [server for server in servers if run and server["run"] == run.get("id")]


def billed_edge(created, moment):
    """The end of the billed hour `moment` (unix seconds) is in, for a server created at `created`: the next full hour
    since the creation, strictly after `moment` (at an hour's very edge the next one has begun)."""
    return created + (int((moment - created) // BILLING_HOUR_SECONDS) + 1) * BILLING_HOUR_SECONDS


def park_end(run, server, progress):
    """When the parked server of the current run is let go (unix seconds), or None: the worker wrote `stopped` in this
    run, its server is up, and the stop came before its hour's park end (a stop in the hour's last PARK_LEAD_SECONDS is
    not parked)."""
    if not run or run.get("state") != "starting" or not server or server["status"] not in UP_STATUSES:
        return None
    state, stopped_at = worker_progress(progress, run)
    if state != "stopped":
        return None
    end = billed_edge(server["created"], stopped_at) - PARK_LEAD_SECONDS
    return end if stopped_at < end else None


def views(servers, run, now, progress=None):
    """ECS-shaped views (dev_bot.task_view) of the run: (running, stopping). `running`: the current run's server while
    it starts or runs (or is being created: claimed moments ago, no server yet), and while it is parked up to
    PARK_ROUTE_MARGIN_SECONDS before the park's end (`parked`: messages go to its queue and wake it); `stopping`: the
    current run's server after /down's fallback or the maximum, once its worker stopped and it is not (or no longer)
    parked, and any other server not yet off (a previous run's, being deleted)."""
    running, stopping = [], []
    current = run if active(run) else None
    own = run_servers(servers, current)
    state, _updated = worker_progress(progress, current)
    recovery = (current or {}).get("recovery")
    for server in servers:
        view = {
            "arn": f"hetzner:{server['id']}",
            "startedAt": datetime.datetime.fromtimestamp(server["created"], datetime.timezone.utc),
            "taskDefinitionArn": (current or {}).get("taskDefinitionArn", "") if server in own else "",
        }
        if server in own and recovery and current.get("state") == "starting":
            # Being brought back on the same server, or held there with the attempts spent: messages go to its queue,
            # no new server (a message or /up tries again on a held one: dev_bot.hetzner_retry)
            held = bool(recovery.get("gaveUp"))
            until = billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS
            if held and recovery.get("wake") is False:
                # Held after the maximum's stop: no wake; a message takes the stopping path (a new run after it)
                stopping.append({**view, "lastStatus": "DEACTIVATING"})
                continue
            running.append(
                {**view, "lastStatus": "PROVISIONING", "recovering": not held, "held": held, "heldUntil": until}
            )
            continue
        if server["status"] == "off":
            continue
        parked_until = park_end(current, server, progress) if server in own else None
        if parked_until is not None and now < parked_until - PARK_ROUTE_MARGIN_SECONDS:
            running.append({**view, "lastStatus": "RUNNING", "parked": True, "parkedUntil": parked_until})
        elif (
            server in own
            and current.get("state") == "starting"
            and server["status"] in UP_STATUSES
            and state != "stopped"
        ):
            running.append({**view, "lastStatus": "RUNNING" if server["status"] == "running" else "PROVISIONING"})
        else:
            stopping.append({**view, "lastStatus": "DEACTIVATING"})
    if current and current.get("state") == "starting" and not own and not current.get("serverId"):
        if now - current.get("createdAt", 0) < CREATE_GRACE_SECONDS:
            running.append(
                {
                    "arn": "hetzner:new",
                    "lastStatus": "PROVISIONING",
                    "startedAt": None,
                    "taskDefinitionArn": current.get("taskDefinitionArn", ""),
                }
            )
    return running, stopping


def plan_tick(run, servers, progress, now, max_run_seconds):
    """What the minute tick does, from one snapshot: {"run": the run record to write first (None: unchanged),
    "delete": [(server id, line)], "shutdown": [server id], "say": [line], "ended": bool}. A line is
    (catalogue key, params) or None. The record write comes first; the actions only once it succeeded."""
    plan = {"run": None, "delete": [], "shutdown": [], "poweroff": [], "recover": [], "say": [], "ended": False}
    current = run if active(run) else None
    for server in servers:
        if current and server["run"] == current["id"]:
            continue
        if server["status"] == "deleting":
            continue
        # A server that is not the current run's: an ended run's whose deletion failed (said already), or one nobody
        # knows (a lost record, a start that lost its claim): deleted, and said
        known = bool(run) and server["run"] == run.get("id")
        plan["delete"].append((server["id"], None if known else ("hetzner.unknown_server", {"name": server["name"]})))
    if not current:
        return plan
    own = run_servers(servers, current)
    state, updated = worker_progress(progress, current)
    seen = state is not None
    stopping = current.get("state") == "stopping"
    created = current.get("createdAt", 0)

    def end(outcome, line, server=None):
        # Its certificates wait in the record until the CRL holds them (dev_bot.hetzner_revoke_pending)
        plan["run"] = {
            **current,
            "state": "ended",
            "outcome": outcome,
            "endedAt": int(now),
            "revoke": to_revoke(current),
        }
        plan["ended"] = True
        if server is not None and server["status"] != "deleting":
            plan["delete"].append((server["id"], None))
        plan["say"].append(line)
        return plan

    stopped_line = ("stopped.worker", {})
    # The worker said its own stop line (and, parked, until when its server stays): its deletion is said no more
    quiet = None
    if not own:
        if current.get("serverId"):
            # Deleted outside the bot (the Hetzner console, an API call)
            if state == "stopped" or (current.get("recovery") or {}).get("heldOff"):
                return end("stopped", quiet)
            if stopping:
                return end("stopped", stopped_line)
            return end("gone", ("hetzner.server_gone", {}))
        if stopping:
            # /down before the server existed: nothing ran; a start still creating it finds the run ended and
            # deletes its server
            return end("stopped", stopped_line)
        if now - created > CREATE_GRACE_SECONDS:
            return end("not_created", ("hetzner.not_created", {}))
        return plan
    server = own[0]
    for extra in own[1:]:
        plan["delete"].append((extra["id"], ("hetzner.unknown_server", {"name": extra["name"]})))
    status = server["status"]
    recovery = current.get("recovery")
    if recovery and not stopping:
        return recovering(plan, current, server, recovery, state, updated, now, end)

    def recover(line, late_line):
        # The same server again; in the backstop's minutes the backstop wins (deleted before the next hour)
        if now >= billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS:
            return end("unexpected", late_line, server)
        return attempt(plan, current, {"since": int(now)}, server, now, line)

    max_stop = current.get("stopReason") == "max"
    if status == "off":
        if state == "stopped":
            if max_stop:
                # The maximum's stop, at the hour's edge already: the run ends
                return end("stopped", quiet, server)
            stop_end = billed_edge(server["created"], updated) - PARK_LEAD_SECONDS
            if updated < stop_end and now < stop_end - PARK_ROUTE_MARGIN_SECONDS:
                # Parked, and powered off from outside before its park's end (the console, maintenance): held
                return hold(plan, current, server, now, None)
            # The host's own poweroff at the park's end, or a stop in the hour's last minutes: at the edge already
            return end("stopped", quiet, server)
        if stopping:
            # A /down's fallback or the maximum's stop that went off without the worker's `stopped`
            return hold(plan, current, server, now, ("hetzner.stop_held", {}), wake=not max_stop)
        if not seen:
            # A failed bootstrap powers the server off (fail closed): started again on it
            return recover(("hetzner.start_retry", {}), ("hetzner.start_failed", {}))
        # Off without the worker's stop: the hour is paid, the same server is powered on again
        return recover(("hetzner.restarting", {}), ("hetzner.stopped_unexpected", {}))
    if status not in UP_STATUSES and status not in STOPPING_STATUSES:
        return plan
    age_of_record = now - updated if seen else None
    if state == "stopped" and max_stop:
        # The maximum's stop is done (the worker saved): the run ends, at the hour's edge already
        return end("stopped", quiet, server)
    if state == "stopped" and now >= billed_edge(server["created"], updated) - PARK_BACKSTOP_SECONDS:
        # The backstop: the park is over (or there was none) and the server is still here, PARK_BACKSTOP_SECONDS before
        # the end of the hour the worker stopped in: deleted now, before another hour is billed
        return end("stopped", quiet, server)
    if stopping:
        requested = current.get("stopRequestedAt") or now
        if not seen:
            # Nothing to save: the worker never started; powered off and held
            return hold(plan, current, server, now, None, wake=not max_stop)
        if now - requested > STOP_GRACE_SECONDS:
            # The worker did not finish its stop: powered off and held to the backstop
            return hold(plan, current, server, now, ("hetzner.stop_held", {}), wake=not max_stop)
        sent = current.get("shutdownSentAt")
        if status == "running" and (not sent or now - sent > SHUTDOWN_RESEND_SECONDS):
            plan["run"] = {**current, "shutdownSentAt": int(now)}
            plan["shutdown"].append(server["id"])
        return plan
    if now >= max_stop_at(current, server, max_run_seconds):
        plan["run"] = {
            **current,
            "state": "stopping",
            "stopReason": "max",
            "stopRequestedAt": int(now),
            "shutdownSentAt": int(now),
        }
        plan["shutdown"].append(server["id"])
        plan["say"].append(("hetzner.max_run", {"hours": int(max_run_seconds // 3600)}))
        return plan
    if not seen:
        if now - created > START_STALE_SECONDS:
            return recover(("hetzner.start_retry", {}), ("hetzner.start_failed", {}))
        return plan
    if state in ("starting", "running", "stopping") and age_of_record > HEARTBEAT_STALE_SECONDS:
        minutes = {"minutes": int(age_of_record // 60)}
        return recover(("hetzner.no_heartbeat_restart", minutes), ("hetzner.no_heartbeat", minutes))
    down = current.get("downRequestedAt")
    if down_done(current, progress):
        # The worker stopped for that /down (parked now): its request is done, so a worker woken later on this server
        # is never taken for the one that did not stop
        plan["run"] = without_down(current)
        return plan
    if down and now - down > STOP_GRACE_SECONDS:
        # /down went through the worker's queue and the worker did not stop: the server is shut down (SIGTERM, a save)
        plan["run"] = {
            **current,
            "state": "stopping",
            "stopReason": "down",
            "stopRequestedAt": int(now),
            "shutdownSentAt": int(now),
        }
        plan["shutdown"].append(server["id"])
        return plan
    # Parked (the worker stopped, its billed hour not over): left alone until the backstop above
    return plan


def without_stop(run):
    """The run without the fields of a stop (STOP_FIELDS): none of them may act on a worker woken later."""
    return {key: value for key, value in run.items() if key not in STOP_FIELDS}


def hold(plan, run, server, now, line, wake=True):
    """Held off to the backstop: the run stays (`starting`, held), its server is powered off when it is up, and a
    message or /up powers it on again (`wake`; not after the maximum: the run ends at the backstop)."""
    recovery = {"since": int(now), "lastAt": int(now), "gaveUp": True, "heldOff": True, "wake": wake}
    if server and server["status"] in UP_STATUSES:
        recovery["offSentAt"] = int(now)
        plan["poweroff"].append(server["id"])
    plan["run"] = {**without_stop(run), "state": "starting", "recovery": recovery}
    if line and server:
        key, params = line
        until = billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS
        plan["say"].append((key, {**params, "until": until}))
    return plan


def down_hold(run, servers, now):
    """/down before the worker started (it has written nothing of its own in this run): the plan that holds the run's
    server off to its backstop (powered off when it is up; none yet: the start powers it off as it records it)."""
    plan = {"run": None, "poweroff": [], "say": []}
    own = run_servers(servers, run)
    return hold(plan, run, own[0] if own else None, now, None)


def max_stop_at(run, server, max_run_seconds):
    """When the maximum's stop starts: PARK_LEAD_SECONDS before the last billed-hour edge within the run's maximum (at
    least the first edge, for a maximum under an hour), so the stop ends in that hour's last minutes and the server goes
    at the edge, while the certificates (valid to the claim + the maximum + an hour) stay valid."""
    created = server["created"]
    hours = max(1, int((run.get("createdAt", created) + max_run_seconds - created) // BILLING_HOUR_SECONDS))
    return created + hours * BILLING_HOUR_SECONDS - PARK_LEAD_SECONDS


def attempt(plan, run, recovery, server, now, line=None):
    """One more attempt on the same server: power it on when it is off, reset it when it is up (the bootstrap runs at
    every boot). The run record first; `line`: the 🔴 of the first attempt."""
    plan["run"] = {
        **run,
        "recoveryAttempts": int(run.get("recoveryAttempts") or 0) + 1,
        "recovery": {**recovery, "lastAt": int(now), "gaveUp": False, "heldOff": False},
    }
    plan["recover"].append((server["id"], "poweron" if server["status"] == "off" else "reset"))
    if line:
        plan["say"].append(line)
    return plan


def give_up(plan, run, recovery, server, now, reason, params):
    """The attempts are spent: one 🔴 with the reason; the server stays to its billed hour's backstop (a message or /up
    meanwhile tries again on it: retry_record)."""
    plan["run"] = {**run, "recovery": {**recovery, "gaveUp": True}}
    until = billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS
    plan["say"].append(("hetzner.not_back", {"reason": reason, "reason_params": params, "until": until}))
    return plan


def recovering(plan, run, server, recovery, state, updated, now, end):
    """The tick for a server being brought back on the same server (or given up on, or held off, to the backstop)."""
    last = recovery.get("lastAt", 0)
    if recovery.get("heldOff"):
        # Held off: only a wake brings it back (retry_record); powered off again while it is up, deleted at the backstop
        if now >= billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS:
            return end("stopped", None, server)
        if server["status"] in UP_STATUSES and now - recovery.get("offSentAt", 0) >= POWEROFF_RESEND_SECONDS:
            plan["run"] = {**run, "recovery": {**recovery, "offSentAt": int(now)}}
            plan["poweroff"].append(server["id"])
        return plan
    if state is not None and updated is not None and updated > last:
        # The worker wrote its own record after the last attempt: back (and from here on as any run)
        plan["run"] = {**run, "recovery": None}
        return plan
    if now >= billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS:
        # The backstop wins over any attempt: deleted before the next hour starts, quietly (the 🔴 was said)
        return end("unexpected", None, server)
    if recovery.get("gaveUp"):
        return plan
    attempts = int(run.get("recoveryAttempts") or 0)
    if server["status"] == "off":
        # Off again (the attempt did not take, a failed bootstrap again, the owner powered it off again): a backoff
        if now - last < RETRY_BACKOFF_SECONDS * 2 ** max(0, attempts - 1):
            return plan
        if attempts < MAX_RECOVERY_ATTEMPTS:
            return attempt(plan, run, recovery, server, now)
        return give_up(plan, run, recovery, server, now, "hetzner.reason.stayed_off", {})
    if server["status"] in UP_STATUSES and now - last > RECOVERY_WAIT_SECONDS:
        if attempts < MAX_RECOVERY_ATTEMPTS:
            return attempt(plan, run, recovery, server, now)
        minutes = int((now - last) // MINUTE)
        return give_up(plan, run, recovery, server, now, "hetzner.reason.no_sign_of_life", {"minutes": minutes})
    return plan


def retry_record(run, server, now):
    """The owner's message or /up while the server is held (off, or its attempts spent): a wake, the run record of a
    power-on (a reset when it is still up) of the same server. Not a recovery attempt: the count starts from none, and a
    wake that fails takes the recovery path. The stop's fields go (without_stop). None when it is not held, cannot be
    woken (the maximum's stop) or the backstop's minutes have begun."""
    recovery = (run or {}).get("recovery")
    if not recovery or not recovery.get("gaveUp") or not server or recovery.get("wake") is False:
        return None
    if now >= billed_edge(server["created"], now) - PARK_BACKSTOP_SECONDS:
        return None
    plan = {"run": None, "recover": [], "say": []}
    attempt(plan, {**without_stop(run), "recoveryAttempts": -1}, {"since": int(now), "wake": True}, server, now)
    return plan


def claimable(run, servers):
    """A new run may be claimed: no run is starting or stopping and every server of the project is off or being
    deleted (a previous worker has saved its session)."""
    if active(run):
        return False
    return all(server["status"] in ("off", "deleting") for server in servers)


def server_request(name_prefix, run_id, settings, user_data, firewall_id):
    """The create request of a run's server (the location is added per try)."""
    return {
        "name": f"{name_prefix}-{run_id}",
        "server_type": settings["server_type"],
        "image": settings["image"],
        "labels": {PROJECT_LABEL: name_prefix, RUN_LABEL: run_id},
        "user_data": user_data,
        "firewalls": [{"firewall": firewall_id}],
        "public_net": {"enable_ipv4": True, "enable_ipv6": True},
        "start_after_create": True,
    }


def settings_from_environment(environ=None):
    """dev-bot's HETZNER_SETTINGS (dev_worker.tf): the stack's side of a run's launch."""
    value = (environ if environ is not None else os.environ).get("HETZNER_SETTINGS", "")
    return json.loads(value) if value else {}
