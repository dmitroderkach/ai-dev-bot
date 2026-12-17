/**
 * The checks of a commit, also where the check-runs API is closed (docs/DEV_WORKER.md, "Green checks"): a project
 * repository may be private, and the fine-grained `github_read_token` has no Checks permission, so GET
 * /commits/<sha>/check-runs answers 403 (or 404). The same answer then comes from the Actions API: the commit's
 * workflow runs (the latest attempt of each, as GitHub lists them) and their jobs (filter=latest) as check-run-like
 * entries; a run without jobs yet counts as itself (pending). Scheduled and dispatched runs and the publish request
 * workflow are left out (they test nothing of the commit). The Python twin: modules/stack/lambda/github_checks.py.
 */

/** A check run, or a workflow job in its place. */
export interface CommitCheck {
  name: string;
  status: string;
  conclusion?: string | null;
}

/** A GitHub GET of a path below https://api.github.com/ (the caller's client: token, retries). */
export type GitHubGet = <T>(path: string) => Promise<T>;

interface WorkflowRunLike {
  id: number;
  name?: string | null;
  path?: string | null;
  event?: string;
  status?: string | null;
  conclusion?: string | null;
}

const CLOSED_STATUSES = [403, 404];
const CHECK_EVENTS = ['push', 'pull_request', 'pull_request_target', 'merge_group'];
const REQUEST_WORKFLOWS = ['.github/workflows/dev-worker-publish.yml'];
const PER_PAGE = 100;
const MAX_PAGES = 5;

/** The HTTP status an error carries (GitHubApiError's `status`), if any. */
const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

/** A workflow run's file name (its name when GitHub gives none). */
const workflowFile = (path: string | null | undefined): string =>
  String(path ?? '')
    .split('/')
    .pop() || 'workflow';

/** A workflow run that checks its commit (not a scheduled or dispatched one, not the publish request). */
export const checksItsCommit = (run: WorkflowRunLike): boolean =>
  CHECK_EVENTS.includes(String(run.event)) &&
  !REQUEST_WORKFLOWS.includes(String(run.path ?? '').split('@')[0]);

async function paged<T>(get: GitHubGet, path: string, key: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const answer = await get<Record<string, T[] | undefined>>(
      `${path}&per_page=${PER_PAGE}&page=${page}`
    );
    const batch = answer[key] ?? [];
    items.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  return items;
}

/** The commit's checks from the Actions API. */
export async function actionsChecks(
  get: GitHubGet,
  repo: string,
  sha: string
): Promise<CommitCheck[]> {
  const runs = await paged<WorkflowRunLike>(
    get,
    `repos/${repo}/actions/runs?head_sha=${sha}`,
    'workflow_runs'
  );
  const checks: CommitCheck[] = [];
  for (const run of runs.filter(checksItsCommit)) {
    const jobs = await paged<CommitCheck>(
      get,
      `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest`,
      'jobs'
    );
    if (!jobs.length) {
      checks.push({
        name: run.name ?? workflowFile(run.path),
        status: String(run.status ?? 'queued'),
        conclusion: run.conclusion ?? null,
      });
    }
    checks.push(
      ...jobs.map((job) => ({
        name: job.name,
        status: job.status,
        conclusion: job.conclusion ?? null,
      }))
    );
  }
  return checks;
}

/** The commit's check runs, or where that API is closed (a private repository) its workflow jobs. */
export async function commitChecks(
  get: GitHubGet,
  repo: string,
  sha: string,
  perPage: number = PER_PAGE
): Promise<CommitCheck[]> {
  try {
    const answer = await get<{ check_runs?: CommitCheck[] }>(
      `repos/${repo}/commits/${sha}/check-runs?per_page=${perPage}`
    );
    return answer.check_runs ?? [];
  } catch (error) {
    if (!CLOSED_STATUSES.includes(statusOf(error) ?? 0)) throw error;
    return actionsChecks(get, repo, sha);
  }
}
