"""Scheduler Lambda (modules/stack/oncall_schedule.tf): EventBridge Scheduler starts the project's scheduled workflows
(the daily on-call, the weekly Claude Code update) through workflow_dispatch with the automation GitHub App, and mints a
short-lived App token for the Claude Code update job (action app_token: push a branch and open the PR as the App, so
the PR's checks run; a PR opened with GITHUB_TOKEN starts no workflows).

Env: GITHUB_OWNER, GITHUB_REPO, GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_SECRET_ARN,
SCHEDULED_WORKFLOW, SCHEDULED_REF.
"""

import json
import os
import time
import urllib.request

import boto3
import jwt

_secrets_client = boto3.client("secretsmanager")
_secret_cache = {}


def _read_secret(secret_arn):
    cached = _secret_cache.get(secret_arn)
    if cached is not None:
        return cached
    value = _secrets_client.get_secret_value(SecretId=secret_arn).get("SecretString")
    if value is None:
        raise ValueError(f"SecretString is empty for secret: {secret_arn}")
    _secret_cache[secret_arn] = value
    return value


def _github_app_jwt():
    private_key = _read_secret(os.environ["GITHUB_APP_PRIVATE_KEY_SECRET_ARN"])
    now = int(time.time())
    payload = {"iat": now - 60, "exp": now + 540, "iss": os.environ["GITHUB_APP_ID"]}
    return jwt.encode(payload, private_key, algorithm="RS256")


def _github_installation_token(permissions=None):
    """An installation token of the App; with `permissions`, narrowed to them and to this repository."""
    url = f"https://api.github.com/app/installations/{os.environ['GITHUB_APP_INSTALLATION_ID']}/access_tokens"
    body = None
    if permissions:
        body = json.dumps({"repositories": [os.environ["GITHUB_REPO"]], "permissions": permissions}).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        method="POST",
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {_github_app_jwt()}",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "ai-dev-bot-scheduler",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))["token"]


def _github_dispatch_workflow(workflow, ref, installation_token):
    owner, repo = os.environ["GITHUB_OWNER"], os.environ["GITHUB_REPO"]
    req = urllib.request.Request(
        url=f"https://api.github.com/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches",
        method="POST",
        data=json.dumps({"ref": ref}).encode("utf-8"),
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {installation_token}",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ai-dev-bot-scheduler",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as response:
        return response.status


def schedule_handler(event, _context):
    """EventBridge Scheduler: start the scheduled workflow with workflow_dispatch (GitHub's own `schedule` trigger runs
    hours late and is disabled after 60 days without activity in a public repository; a dispatch runs at once)."""
    if (event or {}).get("action") == "app_token":
        # For the weekly Claude Code update job: valid for an hour; workflows: the bump edits a workflow file
        token = _github_installation_token({"contents": "write", "pull_requests": "write", "workflows": "write"})
        return {"token": token}
    workflow = (event or {}).get("workflow") or os.environ["SCHEDULED_WORKFLOW"]
    ref = (event or {}).get("ref") or os.environ.get("SCHEDULED_REF", "main")
    status = _github_dispatch_workflow(workflow, ref, _github_installation_token())
    print(f"dispatched {workflow} on {ref}: HTTP {status}")
    return {"statusCode": status, "body": f"dispatched {workflow} on {ref}"}
