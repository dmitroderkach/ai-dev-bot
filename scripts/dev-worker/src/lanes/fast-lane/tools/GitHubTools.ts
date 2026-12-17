import { inject, injectable } from '../../../di/decorators';
import { ONCALL } from '../../../constants/oncall';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { projectConfig } from '../../../utils/Project';
import { commitChecks } from '../../../utils/github/CommitChecks';
import { clipCounted } from '../../../utils/telegram/TextClip';
import {
  dataNote,
  LIMITS,
  OUTSIDE_TITLES_NOTE,
  plainJobLog,
  safeName,
  safePath,
  stepSection,
  trustedGithubUser,
  trustedRef,
  trustedRun,
  type GitHubUser,
  type JobStep,
  type WorkflowRun,
} from '../../../utils/fast-lane/ToolGuards';
import { FastLaneGitHub } from './FastLaneGitHub';

const errorText = (error: unknown, max: number): string =>
  String((error as Error)?.message ?? error).slice(0, max);
const ERROR_SHOWN_MAX = 200;
const QUERY_MAX = 200;
const RUNS_PER_PAGE = 10;
const JOBS_PER_PAGE = 100;
const CHECKS_PER_PAGE = 50;
const SHA_SHOWN = 7;
/** The on-call tool's answer in a project without a daily on-call (module input oncall_enabled off). */
const NO_ONCALL =
  'This project has no daily on-call (oncall_enabled is off in its stack): there are no on-call reports.';

/** A pull request as the tools read it. */
interface PullRequest {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  html_url: string;
  body?: string | null;
  mergeable_state?: string;
  user?: GitHubUser;
  head: { ref: string; sha: string };
  base: { ref: string };
}

/** A workflow job as run_logs reads it. */
interface WorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion?: string | null;
  html_url?: string;
  steps?: JobStep[];
}

/**
 * The fast lane's GitHub tools (the MCP server of FastLaneTools calls them), all reads of the project's repository with
 * the read-only token the handler keeps: pull requests with their checks, workflow runs and the failed jobs' logs, the
 * on-call reports, files and code search. Text of outside authors (a fork's PR, a branch other than main, a fork's run)
 * is withheld from listings or returned marked as untrusted data.
 */
@injectable()
export class GitHubTools {
  private readonly repo: string;
  /** The project's on-call workflow; empty: no daily on-call. */
  private readonly oncallWorkflow: string;

  constructor(
    @inject(FastLaneGitHub) private readonly github: FastLaneGitHub,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone
  ) {
    const project = projectConfig();
    this.repo = project.repo;
    this.oncallWorkflow = project.oncallWorkflow;
  }

  /** Open (or recently closed) pull requests with their state. */
  public async pullRequests({ state }: { state?: string } = {}): Promise<string> {
    const which = ['open', 'closed', 'all'].includes(String(state)) ? String(state) : 'open';
    const pulls = await this.github.getJson<PullRequest[]>(
      `repos/${this.repo}/pulls?state=${which}&per_page=${LIMITS.LIST_ITEMS}`
    );
    if (!pulls.length) return `No ${which} pull requests.`;
    const outside = pulls.some((pr) => !trustedGithubUser(pr.user));
    // An outside author's title and branch name never reach the main session (pull_request shows them analysed)
    const lines = pulls.map((pr) =>
      trustedGithubUser(pr.user)
        ? `#${pr.number} ${pr.title} [${pr.draft ? 'draft' : pr.state}${pr.merged_at ? ', merged' : ''}] ${pr.head?.ref} ${pr.html_url}`
        : `#${pr.number} (outside: title and branch withheld; use pull_request for an analysed view) [${pr.draft ? 'draft' : pr.state}${pr.merged_at ? ', merged' : ''}] ${pr.html_url}`
    );
    return [...(outside ? [OUTSIDE_TITLES_NOTE] : []), ...lines].join('\n');
  }

  /** One pull request: its description, mergeability and the check runs of its head. */
  public async pullRequest({ number }: { number?: number }): Promise<string> {
    const id = Number(number);
    if (!Number.isInteger(id) || id <= 0) return 'Invalid pull request number.';
    const pr = await this.github.getJson<PullRequest>(`repos/${this.repo}/pulls/${id}`);
    // A private repository: the token reads no check runs, its workflow jobs stand in (CommitChecks)
    const checks = await commitChecks(
      (path) => this.github.getJson(path),
      this.repo,
      pr.head.sha,
      CHECKS_PER_PAGE
    );
    const runs = checks
      .map((run) => `${run.name}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''}`)
      .join(', ');
    const trusted = trustedGithubUser(pr.user);
    // A PR of an outside author: its title and body are untrusted text, analysed in the isolated sub-session
    return clipCounted(
      [
        ...(trusted ? [] : [dataNote(`Pull request #${pr.number} by ${pr.user?.login ?? '?'}`)]),
        `#${pr.number} ${pr.title} (${pr.state}${pr.merged ? ', merged' : ''}${pr.draft ? ', draft' : ''})`,
        `${pr.html_url}`,
        `author ${pr.user?.login ?? '?'}${trusted ? '' : ' (outside author)'}`,
        `head ${pr.head.ref} @ ${pr.head.sha.slice(0, SHA_SHOWN)}, base ${pr.base.ref}, mergeable_state ${pr.mergeable_state ?? '?'}`,
        `checks: ${runs || 'none yet'}`,
        '',
        pr.body ?? '',
      ].join('\n'),
      LIMITS.FILE_CHARS
    );
  }

  /** Recent workflow runs (all workflows or one by file name). */
  public async workflowRuns({ workflow }: { workflow?: string } = {}): Promise<string> {
    const file = workflow ? safeName(workflow) : null;
    if (workflow && !file) return 'Invalid workflow file name.';
    const path = file
      ? `repos/${this.repo}/actions/workflows/${file}/runs?per_page=${RUNS_PER_PAGE}`
      : `repos/${this.repo}/actions/runs?per_page=${RUNS_PER_PAGE}`;
    const { workflow_runs: runs = [] } = await this.github.getJson<{
      workflow_runs?: WorkflowRun[];
    }>(path);
    if (!runs.length) return 'No runs.';
    // An outside run's workflow name, branch and title come from the fork: withheld
    const outside = runs.some((run) => !trustedRun(run, this.repo));
    const lines = runs.map((run) =>
      trustedRun(run, this.repo)
        ? `${run.name} #${run.run_number} ${run.event} ${run.head_branch}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''} ${run.created_at} ${run.html_url}`
        : `(outside run: workflow name and branch withheld) #${run.run_number} ${run.event}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''} ${run.created_at} ${run.html_url}`
    );
    return [...(outside ? [OUTSIDE_TITLES_NOTE] : []), ...lines].join('\n');
  }

  /** A file of the repository (main or another ref). */
  public async readFile({ path, ref }: { path?: string; ref?: string }): Promise<string> {
    const file = safePath(path);
    if (!file) return 'Invalid path.';
    const at = ref ? safePath(ref) : 'main';
    if (!at) return 'Invalid ref.';
    const data = await this.github.getJson<
      { type: string; path: string }[] | { encoding?: string; content: string }
    >(
      `repos/${this.repo}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(at)}`
    );
    if (Array.isArray(data)) {
      const listing = data.map((entry) => `${entry.type} ${entry.path}`).join('\n');
      // File names on another branch or a PR head are anyone's text too
      return trustedRef(at) ? listing : `${dataNote(`Directory ${file} at ${at}`)}\n${listing}`;
    }
    if (data.encoding !== 'base64') return `Not a file: ${file}`;
    const content = clipCounted(
      Buffer.from(data.content, 'base64').toString('utf8'),
      LIMITS.FILE_CHARS
    );
    // Only main is the project's reviewed code; another branch or a PR head is anyone's text
    return trustedRef(at) ? content : `${dataNote(`${file} at ${at}`)}\n${content}`;
  }

  /** A workflow run's failed jobs: their failed steps and the tail of each job's log. */
  public async runLogs({ run }: { run?: string } = {}): Promise<string> {
    const id = /(?:runs\/)?(\d{6,})/.exec(String(run ?? ''))?.[1];
    if (!id) return 'Invalid run: give its id or URL.';
    const info = await this.github.getJson<WorkflowRun>(`repos/${this.repo}/actions/runs/${id}`);
    // A fork's run: even its job names (from the fork's workflow file) are untrusted, so all of it is marked as data
    const mark = trustedRun(info, this.repo) ? '' : `${dataNote(`Outside run ${id}`)}\n`;
    const { jobs = [] } = await this.github.getJson<{ jobs?: WorkflowJob[] }>(
      `repos/${this.repo}/actions/runs/${id}/jobs?per_page=${JOBS_PER_PAGE}`
    );
    const failed = jobs.filter((job) =>
      ['failure', 'timed_out', 'cancelled'].includes(String(job.conclusion))
    );
    if (!jobs.length) return `Run ${id}: no jobs.`;
    if (!failed.length)
      return `${mark}Run ${id}: no failed job (${jobs.map((job) => `${job.name}: ${job.status}${job.conclusion ? `/${job.conclusion}` : ''}`).join(', ')}).`;
    const parts = [dataNote(`Logs of run ${id}`)];
    for (const job of failed.slice(0, LIMITS.RUN_LOG_JOBS)) {
      const failedSteps = (job.steps ?? []).filter((step) => step.conclusion === 'failure');
      const steps = failedSteps.map((step) => step.name);
      let tail: string;
      try {
        const raw = await this.github.getText(`repos/${this.repo}/actions/jobs/${job.id}/logs`);
        // The failed steps' own sections (by the steps' times); the job's tail when they cannot be cut out
        const sections = failedSteps
          .map((step) => {
            const section = stepSection(raw, step);
            return section ? `-- step "${step.name}":\n${plainJobLog(section)}` : null;
          })
          .filter(Boolean);
        const text = sections.length ? sections.join('\n') : plainJobLog(raw);
        tail =
          text.length > LIMITS.RUN_LOG_TAIL_CHARS
            ? `… (${text.length - LIMITS.RUN_LOG_TAIL_CHARS} earlier characters)\n${text.slice(-LIMITS.RUN_LOG_TAIL_CHARS)}`
            : text;
      } catch (error) {
        tail = `(log not readable: ${errorText(error, ERROR_SHOWN_MAX)})`;
      }
      parts.push(
        `== ${job.name}: ${job.conclusion}${steps.length ? `, failed step(s): ${steps.join(', ')}` : ''} ${job.html_url ?? ''}`,
        tail
      );
    }
    if (failed.length > LIMITS.RUN_LOG_JOBS)
      parts.push(`(${failed.length - LIMITS.RUN_LOG_JOBS} more failed job(s) not shown)`);
    return parts.join('\n');
  }

  /**
   * The latest on-call reports (the `oncall` artifact of the runs of the project's on-call workflow, its report.txt): the newest `count`
   * completed runs (default 1, at most 3) with their report text. Untrusted text: the fast lane passes it to its
   * analysis sub-session.
   */
  public async oncallReports({ count }: { count?: number } = {}): Promise<string> {
    if (!this.oncallWorkflow) return NO_ONCALL;
    const n = Math.min(Math.max(Number(count) || 1, 1), ONCALL.REPORTS_MAX);
    const { workflow_runs: runs = [] } = await this.github.getJson<{
      workflow_runs?: WorkflowRun[];
    }>(
      `repos/${this.repo}/actions/workflows/${this.oncallWorkflow}/runs?status=completed&per_page=${RUNS_PER_PAGE}`
    );
    if (!runs.length) return 'No on-call runs.';
    const zone = this.zone.get();
    const parts = [dataNote('On-call reports')];
    for (const run of runs.slice(0, n)) {
      let report: string;
      try {
        report =
          (await this.github.oncallReport(this.repo, Number(run.id))) ?? '(no report in this run)';
      } catch (error) {
        report = `(report not readable: ${errorText(error, ERROR_SHOWN_MAX)})`;
      }
      parts.push(
        `== run ${run.id} ${run.conclusion ?? run.status}, ${new Date(String(run.created_at)).toLocaleString('en-GB', { timeZone: zone })} ${zone} ${run.html_url}`,
        clipCounted(report, LIMITS.LOG_CHARS)
      );
    }
    return parts.join('\n');
  }

  /** Code search in the repository (GitHub code search: needs a token). */
  public async searchCode({ query }: { query?: string }): Promise<string> {
    const text = String(query ?? '').trim();
    if (!text || text.length > QUERY_MAX) return 'Invalid query.';
    const { items = [] } = await this.github.getJson<{ items?: { path: string }[] }>(
      `search/code?q=${encodeURIComponent(`${text} repo:${this.repo}`)}&per_page=${LIMITS.LIST_ITEMS}`
    );
    return items.length ? items.map((item) => item.path).join('\n') : 'Nothing found.';
  }
}
