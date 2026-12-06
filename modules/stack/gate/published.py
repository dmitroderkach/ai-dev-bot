#!/usr/bin/env python3
"""The record of what a gate build ran from (modules/stack/dev_worker_ops.tf; docs/TEMPLATE_UPDATES.md, "What a step
last ran from"): image-publish of dev-worker and telegram-setup call it in post_build, only when the build succeeded.

    published.py <ops bucket> <template repository, empty without one> <step>

step: dev-worker (the worker's :latest and the fast lane's :latest-lambda: one build) or telegram (webhook, menu, bot
settings). It writes published/<step>.json in the ops bucket (each build's role may put only its own key):

    {"step", "template": owner/name or "", "tag": the template's tag or null, "commit": the template commit the build
     checked out (/tmp/template, local.template_checkout) or, without a template, the project's (/tmp/repo),
     "project_commit": the project commit built (/tmp/repo), "built_at": UTC ISO 8601, "build_id"}

template-apply, dev-ops and the scheduler compare the template from its commit to a new tag's commit
(template_pins.published_steps): the next template update runs the step when that span touches the step's inputs, or
when there is no record. Exit 1 when nothing was recorded (the build goes on: the next update runs the step again).
Standard library and the aws CLI only.
"""

import datetime
import json
import os
import re
import subprocess
import sys
import tempfile

STEPS = ("dev-worker", "telegram")
SHA = re.compile(r"^[0-9a-f]{40}$")
TAG = re.compile(r"^v\d+\.\d+\.\d+(?:-rc\.\d+)?$")
PROJECT_CHECKOUT = "/tmp/repo"
TEMPLATE_CHECKOUT = "/tmp/template"


def git(directory, *args):
    """The output of a git command in `directory`, stripped; "" when it fails."""
    result = subprocess.run(["git", "-C", directory, *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


def record(step, template, environ, git=git, now=None):
    """The record of `step` (ValueError when the checkouts do not say what was built)."""
    if step not in STEPS:
        raise ValueError(f"unknown step {step!r}")
    project_commit = git(PROJECT_CHECKOUT, "rev-parse", "HEAD")
    if not SHA.match(project_commit):
        raise ValueError(f"no project commit in {PROJECT_CHECKOUT}")
    tag = None
    commit = project_commit
    if template:
        commit = git(TEMPLATE_CHECKOUT, "rev-parse", "HEAD")
        # The checkout fetched exactly one tag, the one the project pins (local.template_checkout)
        tags = [name for name in git(TEMPLATE_CHECKOUT, "tag", "--points-at", "HEAD").split() if TAG.match(name)]
        if not SHA.match(commit) or len(tags) != 1:
            raise ValueError(f"no template checkout of one tag in {TEMPLATE_CHECKOUT} ({commit or '?'}, tags {tags})")
        tag = tags[0]
    built_at = (now or datetime.datetime.now(datetime.timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "step": step,
        "template": template,
        "tag": tag,
        "commit": commit,
        "project_commit": project_commit,
        "built_at": built_at,
        "build_id": environ.get("CODEBUILD_BUILD_ID", ""),
    }


def put(bucket, key, value, run=subprocess.run):
    """PutObject of the record (the only S3 right the build has on it); True when written."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
        json.dump(value, handle)
        path = handle.name
    try:
        result = run(
            ["aws", "s3api", "put-object", "--bucket", bucket, "--key", key, "--body", path,
             "--content-type", "application/json", "--output", "text", "--query", "ETag"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
    finally:
        os.unlink(path)
    if result.returncode != 0:
        print(result.stdout)
    return result.returncode == 0


def main(argv, environ=os.environ, git=git, run=subprocess.run):
    if len(argv) != 3 or not argv[0]:
        print("usage: published.py <ops bucket> <template repository or empty> <dev-worker|telegram>")
        return 2
    bucket, template, step = argv
    try:
        value = record(step, template, environ, git)
    except ValueError as error:
        print(f"published/{step}.json not written: {error}; the next template update runs the step again")
        return 1
    key = f"published/{step}.json"
    if not put(bucket, key, value, run):
        print(f"{key} not written; the next template update runs the step again")
        return 1
    print(f"recorded s3://{bucket}/{key}: {json.dumps(value)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
