"""The checks of a commit, also where the check-runs API is closed (docs/DEV_WORKER.md, "Green checks").

A project repository may be private (docs/SETUP.md, step 1). The gate's reads then go with `github_read_token`, a
fine-grained token, and a fine-grained token has no Checks permission: GET /commits/<sha>/check-runs answers 403 (or
404) on a private repository. The same verdicts then come from the Actions API: the commit's workflow runs (GET
/actions/runs?head_sha=…, paginated; the latest attempt of each, as GitHub lists them), their jobs (the latest attempt:
filter=latest) as check-run-like {name, status, conclusion, check_suite: {id}}; a run without jobs yet (queued) counts
as itself (pending), a run that completed without jobs as its own conclusion (skipped, …). Runs that test nothing of the
commit are left out as the callers leave out their check runs: scheduled and dispatched runs (the on-call, the Claude
Code update) and the publish request workflow. Check runs of other apps are not in the Actions API: on a private
repository only GitHub Actions counts.

Shared by dev-ops (the green-checks rule), the scheduler (template updates), template-apply and github-gate; the fast
lane's TypeScript twin: scripts/dev-worker/src/utils/github/CommitChecks.ts. Standard library only.
"""

# Answers of a closed check-runs API (a fine-grained token on a private repository)
CLOSED_STATUSES = (403, 404)
# Workflow runs that check a commit (dev_ops.CHECK_EVENTS); the workflow that only asks for the publish (it waits for
# the other checks)
CHECK_EVENTS = {"push", "pull_request", "pull_request_target", "merge_group"}
REQUEST_WORKFLOWS = {".github/workflows/dev-worker-publish.yml"}
PER_PAGE = 100
MAX_PAGES = 5


def http_status(error):
    """The HTTP status of an error of any of the callers' clients (urllib's `code`, their own `status`), or None."""
    for name in ("status", "code"):
        value = getattr(error, name, None)
        if isinstance(value, int):
            return value
    return None


def checks_workflow_run(run):
    """A workflow run that checks its commit (not a scheduled or dispatched one, not the publish request)."""
    return run.get("event") in CHECK_EVENTS and (run.get("path") or "").split("@")[0] not in REQUEST_WORKFLOWS


def paged(get, path, key):
    """Every item under `key` of a paginated list (at most MAX_PAGES pages of PER_PAGE)."""
    items = []
    for page in range(1, MAX_PAGES + 1):
        batch = (get(f"{path}&per_page={PER_PAGE}&page={page}") or {}).get(key) or []
        items += batch
        if len(batch) < PER_PAGE:
            break
    return items


def workflow_runs(get, repo, sha):
    return paged(get, f"/repos/{repo}/actions/runs?head_sha={sha}", "workflow_runs")


def actions_checks(get, repo, sha, include_run=checks_workflow_run):
    """The commit's checks from the Actions API (check-run-like dicts)."""
    checks = []
    for run in workflow_runs(get, repo, sha):
        if not include_run(run):
            continue
        suite = {"id": run.get("check_suite_id")}
        jobs = paged(get, f"/repos/{repo}/actions/runs/{run['id']}/jobs?filter=latest", "jobs")
        if not jobs:
            # Queued with no job yet (pending), or completed without one (its own conclusion)
            name = run.get("name") or (run.get("path") or "workflow").rsplit("/", 1)[-1]
            jobs = [{"name": name, "status": run.get("status"), "conclusion": run.get("conclusion")}]
        for job in jobs:
            checks.append(
                {
                    "name": job.get("name"),
                    "status": job.get("status"),
                    "conclusion": job.get("conclusion"),
                    "check_suite": suite,
                }
            )
    return checks


def commit_checks(get, repo, sha, include_run=checks_workflow_run):
    """(checks, source): the check runs of commit `sha` of `repo` ("checks"), or where that API is closed the Actions
    API's ("actions"). `get(path)`: parsed JSON of a GitHub REST path from the root (/repos/…); an HTTP error raises an
    exception carrying its status (`status` or `code`). A failure of the Actions API raises."""
    try:
        answer = get(f"/repos/{repo}/commits/{sha}/check-runs?per_page={PER_PAGE}") or {}
        return answer.get("check_runs", []), "checks"
    except Exception as error:
        if http_status(error) not in CLOSED_STATUSES:
            raise
        print(f"check runs of {sha[:7]}: HTTP {http_status(error)}: from the Actions API (a private repository)")
    return actions_checks(get, repo, sha, include_run), "actions"
