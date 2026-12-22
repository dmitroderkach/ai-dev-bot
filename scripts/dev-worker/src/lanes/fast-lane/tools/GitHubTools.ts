import { inject, injectable } from '../../../di/decorators';
import { ONCALL } from '../../../constants/oncall';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { projectConfig } from '../../../utils/Project';
import { commitChecks } from '../../../utils/github/CommitChecks';
import { Limiter } from '../../../utils/Limiter';
import {
  readDocument,
  requestedRange,
  type DocumentRequest,
} from '../../../utils/fast-lane/DocumentReader';
import { JobLogTails, type JobLog } from '../../../utils/fast-lane/JobLogs';
import {
  githubPageNote,
  pageNumber,
  wholeNumber,
  type PageRequest,
  type TextRange,
} from '../../../utils/fast-lane/TextPages';
import {
  charactersPlace,
  requestedPart,
  UntrustedText,
} from '../../../utils/fast-lane/UntrustedText';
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
import { ANALYST_CAPACITY } from '../session/Analyst';
import { FastLaneGitHub } from './FastLaneGitHub';

const errorText = (error: unknown, max: number): string =>
  String((error as Error)?.message ?? error).slice(0, max);
const ERROR_SHOWN_MAX = 200;
const QUERY_MAX = 200;
const RUNS_PER_PAGE = 10;
const JOBS_PER_PAGE = 100;
const CHECKS_PER_PAGE = 100;
/** Pages of a run's jobs read at most (a matrix has at most 256 jobs). */
const JOB_PAGES_MAX = 10;
/** Job logs downloaded at once. */
const LOGS_AT_ONCE = 4;
/** The contents API lists at most this many entries of a directory. */
const DIRECTORY_MAX = 1000;
/** On-call runs listed at most (GitHub's largest page). */
const RUNS_LISTED_MAX = 100;
const SHA_SHOWN = 7;
/** The on-call tool's answer in a project without a daily on-call (module input oncall_enabled off). */
const NO_ONCALL =
  'This project has no daily on-call (oncall_enabled is off in its stack): there are no on-call reports.';

/** The query of a GitHub page (none for the first one). */
const pageQuery = (page: number): string => (page > 1 ? `&page=${page}` : '');

const wholeText = (text: string): TextRange => ({ start: 0, end: text.length });

/** A listing: the outside note first (the tools taint the turn on it), the items, the page's note. */
const listing = (outside: boolean, lines: string[], note: string | null): string =>
  [...(outside ? [OUTSIDE_TITLES_NOTE] : []), ...lines, ...(note ? [note] : [])].join('\n');

/** A directory's entry and a file as the contents API gives them. */
interface DirectoryEntry {
  type: string;
  path: string;
}
interface FileContents {
  /** `none`: over 1 MB, no content here. */
  encoding?: string;
  content?: string;
  size?: number;
}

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
 * on-call reports, files and code search. Long texts and listings come by pages (TextPages.ts). Text of outside authors
 * (a fork's PR, a branch other than main, a fork's run) is withheld from listings or returned as UntrustedText, which
 * only the isolated analyst reads.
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
  public async pullRequests({
    state,
    page,
  }: { state?: string; page?: number } = {}): Promise<string> {
    const which = ['open', 'closed', 'all'].includes(String(state)) ? String(state) : 'open';
    const at = pageNumber(page);
    const pulls = await this.github.getJson<PullRequest[]>(
      `repos/${this.repo}/pulls?state=${which}&per_page=${LIMITS.LIST_ITEMS}${pageQuery(at)}`
    );
    if (!pulls.length && at === 1) return `No ${which} pull requests.`;
    const note = githubPageNote({
      what: 'pull requests',
      page: at,
      perPage: LIMITS.LIST_ITEMS,
      count: pulls.length,
    });
    const outside = pulls.some((pr) => !trustedGithubUser(pr.user));
    // An outside author's title and branch name never reach the main session (pull_request shows them analysed)
    const lines = pulls.map((pr) =>
      trustedGithubUser(pr.user)
        ? `#${pr.number} ${pr.title} [${pr.draft ? 'draft' : pr.state}${pr.merged_at ? ', merged' : ''}] ${pr.head?.ref} ${pr.html_url}`
        : `#${pr.number} (outside: title and branch withheld; use pull_request for an analysed view) [${pr.draft ? 'draft' : pr.state}${pr.merged_at ? ', merged' : ''}] ${pr.html_url}`
    );
    return listing(outside, lines, note);
  }

  /** One pull request: its description, mergeability and the check runs of its head (a long one by pages). */
  public async pullRequest({
    number,
    ...request
  }: { number?: number } & PageRequest): Promise<string | UntrustedText> {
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
    const text = [
      `#${pr.number} ${pr.title} (${pr.state}${pr.merged ? ', merged' : ''}${pr.draft ? ', draft' : ''})`,
      `${pr.html_url}`,
      `author ${pr.user?.login ?? '?'}${trusted ? '' : ' (outside author)'}`,
      `head ${pr.head.ref} @ ${pr.head.sha.slice(0, SHA_SHOWN)}, base ${pr.base.ref}, mergeable_state ${pr.mergeable_state ?? '?'}`,
      `checks: ${runs || 'none yet'}${checks.length === CHECKS_PER_PAGE ? ` (the first ${CHECKS_PER_PAGE}; there may be more)` : ''}`,
      '',
      pr.body ?? '',
    ].join('\n');
    if (trusted) return readDocument(text, request, { what: `pull request #${id}` });
    // A PR of an outside author: its title and body are untrusted text, analysed in the isolated sub-session
    return new UntrustedText(`pull request #${id}`, text, {
      range: requestedPart(text, wholeText(text), request),
      intro: dataNote(`Pull request #${pr.number} by ${pr.user?.login ?? '?'}`),
    });
  }

  /** Recent workflow runs (all workflows or one by file name). */
  public async workflowRuns({
    workflow,
    page,
  }: { workflow?: string; page?: number } = {}): Promise<string> {
    const file = workflow ? safeName(workflow) : null;
    if (workflow && !file) return 'Invalid workflow file name.';
    const at = pageNumber(page);
    const scope = file ? `actions/workflows/${file}/runs` : 'actions/runs';
    const { workflow_runs: runs = [], total_count: total } = await this.github.getJson<{
      workflow_runs?: WorkflowRun[];
      total_count?: number;
    }>(`repos/${this.repo}/${scope}?per_page=${RUNS_PER_PAGE}${pageQuery(at)}`);
    if (!runs.length && at === 1) return 'No runs.';
    const note = githubPageNote({
      what: 'workflow runs',
      page: at,
      perPage: RUNS_PER_PAGE,
      count: runs.length,
      total,
    });
    // An outside run's workflow name, branch and title come from the fork: withheld
    const outside = runs.some((run) => !trustedRun(run, this.repo));
    const lines = runs.map((run) =>
      trustedRun(run, this.repo)
        ? `${run.name} #${run.run_number} ${run.event} ${run.head_branch}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''} ${run.created_at} ${run.html_url}`
        : `(outside run: workflow name and branch withheld) #${run.run_number} ${run.event}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''} ${run.created_at} ${run.html_url}`
    );
    return listing(outside, lines, note);
  }

  /**
   * A file of the repository (main or another ref) or a directory's listing. Main's text comes by pages or by Markdown
   * section; at any other ref it is anyone's text: the part asked for goes to the isolated analyst.
   */
  public async readFile({
    path,
    ref,
    ...request
  }: { path?: string; ref?: string } & DocumentRequest): Promise<string | UntrustedText> {
    const file = safePath(path);
    if (!file) return 'Invalid path.';
    const at = ref ? safePath(ref) : 'main';
    if (!at) return 'Invalid ref.';
    const url = `repos/${this.repo}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(at)}`;
    const data = await this.github.getJson<DirectoryEntry[] | FileContents>(url);
    const directory = Array.isArray(data);
    let text: string;
    if (directory) {
      text = data.map((entry) => `${entry.type} ${entry.path}`).join('\n');
      if (data.length >= DIRECTORY_MAX) text += `\n(GitHub lists only the first ${DIRECTORY_MAX})`;
    } else if (data.encoding === 'base64') {
      text = Buffer.from(data.content ?? '', 'base64').toString('utf8');
    } else if (data.encoding === 'none') {
      // Over 1 MB the JSON answer has no content
      if (Number(data.size) > LIMITS.FILE_BYTES_MAX)
        return `Too large to read here: ${file} has ${data.size} bytes (at most ${LIMITS.FILE_BYTES_MAX}); the worker can read it.`;
      text = await this.github.getRaw(url);
    } else return `Not a file: ${file}`;
    // Only main is the project's reviewed code; another branch or a PR head is anyone's text (file names too)
    if (trustedRef(at)) return readDocument(text, request, { what: file });
    const range = requestedRange(text, request.section);
    if (!range) return `[${file} at ${at}: no such section.]`;
    return new UntrustedText(`${file} at ${at}`, text, {
      range: requestedPart(text, range, request),
      intro: dataNote(`${directory ? 'Directory ' : ''}${file} at ${at}`),
    });
  }

  /** All jobs of a run (the latest attempt), up to JOB_PAGES_MAX pages. */
  private async runJobs(id: string): Promise<{ jobs: WorkflowJob[]; total: number }> {
    const jobs: WorkflowJob[] = [];
    for (let page = 1; page <= JOB_PAGES_MAX; page++) {
      const { jobs: batch = [], total_count: total = 0 } = await this.github.getJson<{
        jobs?: WorkflowJob[];
        total_count?: number;
      }>(`repos/${this.repo}/actions/runs/${id}/jobs?per_page=${JOBS_PER_PAGE}${pageQuery(page)}`);
      jobs.push(...batch);
      if (batch.length < JOBS_PER_PAGE || page === JOB_PAGES_MAX)
        return { jobs, total: Math.max(total, jobs.length) };
    }
    return { jobs, total: jobs.length };
  }

  /** A failed job's log: its failed steps' own sections (by the steps' times), all of it when they cannot be cut out. */
  private async jobLog(job: WorkflowJob, number: number): Promise<JobLog> {
    const failedSteps = (job.steps ?? []).filter((step) => step.conclusion === 'failure');
    const steps = failedSteps.map((step) => step.name).join(', ');
    const header = `== ${job.name}: ${job.conclusion}${steps ? `, failed step(s): ${steps}` : ''} ${job.html_url ?? ''}`;
    try {
      const raw = await this.github.getText(`repos/${this.repo}/actions/jobs/${job.id}/logs`);
      const sections = failedSteps
        .map((step) => {
          const section = stepSection(raw, step);
          return section ? `-- step "${step.name}":\n${plainJobLog(section)}` : null;
        })
        .filter(Boolean);
      return { number, header, text: sections.length ? sections.join('\n') : plainJobLog(raw) };
    } catch (error) {
      return { number, header, text: `(log not readable: ${errorText(error, ERROR_SHOWN_MAX)})` };
    }
  }

  /**
   * A workflow run's failed jobs: their failed steps and the end of each job's log; with `job` (its number among the
   * failed ones) that job alone, its whole log from `offset` on. For the isolated analyst.
   */
  public async runLogs({
    run,
    job,
    ...request
  }: { run?: string; job?: number } & PageRequest = {}): Promise<string | UntrustedText> {
    const id = /(?:runs\/)?(\d{6,})/.exec(String(run ?? ''))?.[1];
    if (!id) return 'Invalid run: give its id or URL.';
    const info = await this.github.getJson<WorkflowRun>(`repos/${this.repo}/actions/runs/${id}`);
    const { jobs, total } = await this.runJobs(id);
    if (!jobs.length) return `Run ${id}: no jobs.`;
    const unlisted = total > jobs.length ? ` (only the first ${jobs.length} of ${total} jobs)` : '';
    const failed = jobs.filter((item) =>
      ['failure', 'timed_out', 'cancelled'].includes(String(item.conclusion))
    );
    const source = `CI run ${id}`;
    if (!failed.length) {
      const names = jobs.map(
        (item) => `${item.name}: ${item.status}${item.conclusion ? `/${item.conclusion}` : ''}`
      );
      const text = `Run ${id}: no failed job${unlisted} (${names.join(', ')}).`;
      // A fork's run: even its job names (from the fork's workflow file) are untrusted
      return trustedRun(info, this.repo)
        ? readDocument(text, request, { what: source })
        : new UntrustedText(source, text, { intro: dataNote(`Outside run ${id}`) });
    }
    // An offset counts within one job's own log
    const byOffset = request.offset !== undefined || request.limit !== undefined;
    const only = job ?? (byOffset && failed.length === 1 ? 1 : undefined);
    if (only === undefined ? byOffset : !failed[only - 1])
      return `Run ${id} has ${failed.length} failed job(s)${unlisted}: give job, 1-${failed.length}.`;
    const first = only === undefined ? 0 : only - 1;
    const read = failed.slice(first, only ?? LIMITS.RUN_LOG_JOBS);
    const limiter = new Limiter(LOGS_AT_ONCE);
    const logs = await Promise.all(
      read.map((item, index) => limiter.run(() => this.jobLog(item, first + index + 1)))
    );
    const tails = new JobLogTails(logs, {
      perJob: byOffset ? Infinity : LIMITS.RUN_LOG_TAIL_CHARS,
      total: byOffset ? Infinity : ANALYST_CAPACITY,
    });
    const more =
      failed.length > read.length && only === undefined
        ? ` NOT read: failed jobs ${read.length + 1}-${failed.length} (job ${read.length + 1} and so on, one at a time).`
        : '';
    const which =
      only === undefined
        ? `${read.length} of ${failed.length} failed job(s)`
        : `failed job ${only} of ${failed.length}`;
    return new UntrustedText(source, tails.text, {
      ...(byOffset ? { range: tails.jobPart(request) } : {}),
      intro: `${dataNote(`Logs of run ${id}`)}${byOffset ? `\n${logs[0].header}` : ''}`,
      note: [`${which}${unlisted}.${more}`, tails.note].filter(Boolean).join(' '),
      place: (range) => tails.place(range),
    });
  }

  /**
   * The latest on-call reports (the `oncall` artifact of the runs of the project's on-call workflow, its report.txt):
   * `count` completed runs (default 1, at most 3), the newest ones after `skip`, with their report text. Untrusted text:
   * for the isolated analyst.
   */
  public async oncallReports({
    count,
    skip,
    ...request
  }: { count?: number; skip?: number } & PageRequest = {}): Promise<string | UntrustedText> {
    if (!this.oncallWorkflow) return NO_ONCALL;
    const n = wholeNumber(count, { fallback: 1, min: 1, max: ONCALL.REPORTS_MAX });
    const from = wholeNumber(skip, { fallback: 0, min: 0, max: RUNS_LISTED_MAX - n });
    const listed = Math.max(RUNS_PER_PAGE, from + n);
    const { workflow_runs: runs = [], total_count: total } = await this.github.getJson<{
      workflow_runs?: WorkflowRun[];
      total_count?: number;
    }>(
      `repos/${this.repo}/actions/workflows/${this.oncallWorkflow}/runs?status=completed&per_page=${listed}`
    );
    if (!runs.length) return 'No on-call runs.';
    const all = Math.max(total ?? 0, runs.length);
    const chosen = runs.slice(from, from + n);
    if (!chosen.length) return `No on-call run after the newest ${from}: there are ${all}.`;
    const zone = this.zone.get();
    const parts: string[] = [];
    for (const run of chosen) {
      let report: string;
      try {
        report =
          (await this.github.oncallReport(this.repo, Number(run.id))) ?? '(no report in this run)';
      } catch (error) {
        report = `(report not readable: ${errorText(error, ERROR_SHOWN_MAX)})`;
      }
      parts.push(
        `== run ${run.id} ${run.conclusion ?? run.status}, ${new Date(String(run.created_at)).toLocaleString('en-GB', { timeZone: zone })} ${zone} ${run.html_url}`,
        report
      );
    }
    const text = parts.join('\n');
    const next = from + chosen.length;
    const older = next < all ? `; older ones: skip ${next}` : '';
    const same = `count ${n}, skip ${from}`;
    return new UntrustedText('on-call reports', text, {
      range: requestedPart(text, wholeText(text), request),
      intro: dataNote('On-call reports'),
      note: `Reports ${from + 1}-${next} of ${all}, the newest first (runs ${chosen.map((run) => Number(run.id)).join(', ')})${older}.`,
      place: (range, length) => {
        const { what, how } = charactersPlace(range, length);
        return { what, how: `${same}, ${how}` };
      },
    });
  }

  /** Code search in the repository (GitHub code search: needs a token), LIST_ITEMS paths a page. */
  public async searchCode({ query, page }: { query?: string; page?: number }): Promise<string> {
    const text = String(query ?? '').trim();
    if (!text || text.length > QUERY_MAX) return 'Invalid query.';
    const at = pageNumber(page);
    const {
      items = [],
      total_count: total,
      incomplete_results: incomplete,
    } = await this.github.getJson<{
      items?: { path: string }[];
      total_count?: number;
      incomplete_results?: boolean;
    }>(
      `search/code?q=${encodeURIComponent(`${text} repo:${this.repo}`)}&per_page=${LIMITS.LIST_ITEMS}${pageQuery(at)}`
    );
    const note = githubPageNote({
      what: 'files found',
      page: at,
      perPage: LIMITS.LIST_ITEMS,
      count: items.length,
      total,
    });
    const lines = items.length || at > 1 ? items.map((item) => item.path) : ['Nothing found.'];
    if (incomplete) lines.push('(GitHub stopped the search early: there may be more matches)');
    return listing(false, lines, items.length || at > 1 ? note : null);
  }
}
