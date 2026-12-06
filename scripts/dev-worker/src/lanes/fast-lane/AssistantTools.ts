import { inject, injectable } from '../../di/decorators';
import { Translator } from '../../i18n/Translator';
import { ONCALL } from '../../constants/oncall';
import { CloudWatchLogsClient } from '../../clients/CloudWatchLogsClient';
import { StateStore } from '../../clients/StateStore';
import { STATE_KEYS } from '../../constants/state';
import { Clock } from '../../core/Clock';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { ScheduledTaskStore } from '../../services/ScheduledTaskStore';
import { SeriesConfirmations } from '../../services/SeriesConfirmations';
import { TaintGate } from '../../services/TaintGate';
import type { ProgressRecord } from '../../types/progress';
import type { RepeatRule, ScheduledRecord } from '../../types/scheduled';
import { describeRule } from '../../utils/Recurrence';
import { describeTask, newScheduledTask } from '../../utils/OneOffTasks';
import {
  isSeries,
  SCHEDULED_PREFIX,
  scheduledKey,
  validTaskId,
} from '../../utils/ScheduledRecords';
import { describeSeries, localWhen } from '../../utils/ScheduledText';
import {
  draftExpired,
  MAX_SERIES,
  newSeriesDraft,
  pauseSeries,
  resumeSeries,
  seriesInUse,
  skipNext,
  unskipSeries,
  updateSeries,
} from '../../utils/SeriesLifecycle';
import { workerAsleepFromRead } from '../../utils/ProgressRecord';
import {
  dataNote,
  LIMITS,
  logGroupPrefixes,
  logTime,
  logWindow,
  newestEvents,
  OUTSIDE_TITLES_NOTE,
  plainJobLog,
  safeLogGroup,
  safeName,
  safePath,
  stepSection,
  trustedGithubUser,
  trustedRef,
  trustedRun,
  withIndexLine,
  WRITE_MAX_CHARS,
  type GitHubUser,
  type JobStep,
  type WorkflowRun,
} from '../../utils/ToolGuards';
import { projectConfig } from '../../utils/Project';
import { FastLaneGitHub } from './FastLaneGitHub';
import { HandOverService } from './HandOverService';
import { cutText, wellFormed } from '../../utils/TextClip';

const clip = (text: unknown, max: number): string => {
  const value = wellFormed(String(text ?? ''));
  return value.length > max
    ? `${cutText(value, max)}\n… (${value.length - max} more characters)`
    : value;
};
const errorText = (error: unknown, max: number): string =>
  String((error as Error)?.message ?? error).slice(0, max);
const ERROR_SHOWN_MAX = 200;
const PATTERN_MAX = 200;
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
 * The fast lane's tools (the MCP server of FastLaneTools calls them). They run in the Lambda handler, not in the
 * agent: the GitHub token and the AWS credentials stay in the handler, the agent only sees the results. Every tool
 * reads; the writes are the owner's scheduled tasks (a recurring series as a draft, activated only by the owner's ✅
 * under its confirmation), and the worker's memory and plans while the worker sleeps (handed over otherwise). Log
 * text and outside authors' GitHub text are untrusted data: returned marked as such.
 */
@injectable()
export class AssistantTools {
  private readonly logger: Logger;
  private readonly repo: string;
  /** The project's on-call workflow; empty: no daily on-call. */
  private readonly oncallWorkflow: string;
  private readonly memoryPrefix: string;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(SeriesConfirmations) private readonly confirmations: SeriesConfirmations,
    @inject(FastLaneGitHub) private readonly github: FastLaneGitHub,
    @inject(CloudWatchLogsClient) private readonly logs: CloudWatchLogsClient,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(TaintGate) private readonly taint: TaintGate,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('AssistantTools');
    const project = projectConfig();
    this.repo = project.repo;
    this.oncallWorkflow = project.oncallWorkflow;
    // Claude Code's memory project of the worker (memory/<project>/ in the state bucket): its working copy's path
    this.memoryPrefix = `${STATE_KEYS.MEMORY_PREFIX}${process.env.MEMORY_PROJECT ?? `-home-worker-${project.repoName}`}/`;
  }

  private now(): number {
    return this.clock.now();
  }

  /** The owner's working time zone, read fresh (the other lane may have changed it). */
  private ownerZone(): Promise<string> {
    return this.confirmations.timeZone();
  }

  /**
   * True only when the worker certainly does not run (its record says stopped, or a running / starting record went
   * stale). A record that cannot be read is not proof of sleep.
   */
  private workerAsleep(): Promise<boolean> {
    return workerAsleepFromRead(async () => {
      try {
        return await this.store.getJson<ProgressRecord>(STATE_KEYS.PROGRESS);
      } catch (error) {
        this.logger.warn('progress record unreadable: handing the change over', { error });
        throw error;
      }
    });
  }

  private toWorker(task: string): Promise<string> {
    return this.handOver.handOver(
      task,
      "A change of the worker's own files asked in the fast lane."
    );
  }

  private announceSeries(id: string): Promise<boolean> {
    return this.confirmations
      .announce(id, { tainted: this.taint.tainted() })
      .catch((error: unknown) => {
        this.logger.warn(`series ${id}: confirmation not sent`, { error });
        return false;
      });
  }

  /**
   * One of the worker's own files (memory, plans) written by the fast lane: directly while the worker sleeps
   * (conditional writes), otherwise handed over; and handed over too when the worker started while it was written.
   */
  private async writeWorkerFile(
    what: string,
    writes: [string, (current: string | null) => string][],
    description: string
  ): Promise<string> {
    if (!(await this.workerAsleep())) {
      const result = await this.toWorker(description);
      return `The worker is running or starting: it is the only writer of its ${what} now, so the change was handed over to it. ${result}`;
    }
    for (const [key, change] of writes) await this.store.update(key, change);
    if (!(await this.workerAsleep())) {
      await this.toWorker(description);
      return `Written to S3; the worker started meanwhile, so the change was also handed over to it.`;
    }
    return `Written (the worker reads it at its next start).`;
  }

  /** The last N lines of the conversation both lanes write (state/chat-log.jsonl). */
  public async chatLog({ lines }: { lines?: number } = {}): Promise<string> {
    const count = Math.min(Math.max(Number(lines) || LIMITS.CHAT_LINES, 1), LIMITS.CHAT_LINES_MAX);
    const text = (await this.store.get(STATE_KEYS.CHAT_LOG)) ?? '';
    const tail = text.trim().split('\n').filter(Boolean).slice(-count);
    return tail.length ? tail.join('\n') : '(the chat log is empty)';
  }

  /** What the long-running worker is doing now (state/progress.json), or that it has no record. */
  public async progress(): Promise<string> {
    const text = await this.store.get(STATE_KEYS.PROGRESS);
    return text
      ? clip(text, LIMITS.FILE_CHARS)
      : '(no progress record: the worker has not written one)';
  }

  /** The memory index (MEMORY.md): one line per memory. */
  public async memoryIndex(): Promise<string> {
    return (await this.store.get(`${this.memoryPrefix}MEMORY.md`)) ?? '(no memory index)';
  }

  public async memoryRead({ name }: { name?: string }): Promise<string> {
    const file = safeName(name);
    if (!file) return 'Invalid memory file name.';
    const text = await this.store.get(`${this.memoryPrefix}${file}`);
    return text ? clip(text, LIMITS.MEMORY_CHARS) : `No memory file ${file}.`;
  }

  /** A memory file and its MEMORY.md line, while the worker sleeps (otherwise handed over to the worker). */
  public async memoryWrite({
    name,
    content,
    index_line: indexLine,
  }: {
    name?: string;
    content?: string;
    index_line?: string;
  }): Promise<string> {
    const file = safeName(name);
    if (!file || !file.endsWith('.md') || file === 'MEMORY.md')
      return 'Invalid memory file name (a .md file other than MEMORY.md).';
    const body = String(content ?? '');
    if (!body.trim() || body.length > WRITE_MAX_CHARS) return 'Empty or too long content.';
    const line = String(indexLine ?? '').trim();
    if (!line.startsWith('- [') || !line.includes(`](${file})`) || line.includes('\n'))
      return `Invalid index line: one line "- [Title](${file}) — hook".`;
    return this.writeWorkerFile(
      'memory',
      [
        [`${this.memoryPrefix}${file}`, () => (body.endsWith('\n') ? body : `${body}\n`)],
        [`${this.memoryPrefix}MEMORY.md`, (index) => withIndexLine(index, file, line)],
      ],
      `Write the memory file ${file} with this content and put this line into MEMORY.md (asked by the owner in the fast lane):\n${line}\n\n${body}`
    );
  }

  /** A saved plan (plans/<name>), while the worker sleeps (otherwise handed over to the worker). */
  public async planWrite({ name, content }: { name?: string; content?: string }): Promise<string> {
    const file = safeName(name);
    if (!file || !file.endsWith('.md')) return 'Invalid plan name (a .md file name).';
    const body = String(content ?? '');
    if (!body.trim() || body.length > WRITE_MAX_CHARS) return 'Empty or too long content.';
    return this.writeWorkerFile(
      'plans',
      [[`${STATE_KEYS.PLANS_PREFIX}${file}`, () => (body.endsWith('\n') ? body : `${body}\n`)]],
      `Write the saved plan ${file} (plans/, ~/plans) with this content (asked by the owner in the fast lane):\n\n${body}`
    );
  }

  public async plansList(): Promise<string> {
    const keys = await this.store.list(STATE_KEYS.PLANS_PREFIX);
    const names = keys.map((key) => key.slice(STATE_KEYS.PLANS_PREFIX.length)).filter(Boolean);
    return names.length ? names.join('\n') : '(no saved plans)';
  }

  public async planRead({ name }: { name?: string }): Promise<string> {
    const file = safeName(name);
    if (!file) return 'Invalid plan name.';
    const text = await this.store.get(`${STATE_KEYS.PLANS_PREFIX}${file}`);
    return text ? clip(text, LIMITS.PLAN_CHARS) : `No plan ${file}.`;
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
    const checks = await this.github.getJson<{
      check_runs?: { name: string; status: string; conclusion?: string | null }[];
    }>(`repos/${this.repo}/commits/${pr.head.sha}/check-runs?per_page=${CHECKS_PER_PAGE}`);
    const runs = (checks.check_runs ?? [])
      .map((run) => `${run.name}: ${run.status}${run.conclusion ? `/${run.conclusion}` : ''}`)
      .join(', ');
    const trusted = trustedGithubUser(pr.user);
    // A PR of an outside author: its title and body are untrusted text, analysed in the isolated sub-session
    return clip(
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
    const content = clip(Buffer.from(data.content, 'base64').toString('utf8'), LIMITS.FILE_CHARS);
    // Only main is the project's reviewed code; another branch or a PR head is anyone's text
    return trustedRef(at) ? content : `${dataNote(`${file} at ${at}`)}\n${content}`;
  }

  /**
   * A one-off scheduled task ("YYYY-MM-DD HH:MM" in the owner's working time zone, or the given zone), or with
   * `repeat` a recurring series: written as a draft, and the owner gets the confirmation with ✅ / ✖️; it runs only
   * after the owner's ✅.
   */
  public async scheduleAdd({
    when,
    text,
    zone,
    repeat,
  }: {
    when?: string;
    text?: string;
    zone?: string;
    repeat?: Record<string, unknown>;
  }): Promise<string> {
    const owner = await this.ownerZone();
    if (repeat) {
      const records = await this.scheduled.readAll();
      if (seriesInUse(records, this.now()) >= MAX_SERIES)
        return `Not created: the owner already has ${MAX_SERIES} series (the limit); cancel one first.`;
      const { record, error } = newSeriesDraft({ repeat, text }, { now: this.now(), zone: owner });
      if (error || !record) return `Not created: ${error}.`;
      await this.store.put(scheduledKey(record.id), JSON.stringify(record));
      const shown = await this.announceSeries(record.id);
      return (
        `Draft series ${record.id}: ${describeRule(this.i18n, record.repeat as RepeatRule)} (${owner}). ` +
        (shown
          ? 'The owner got the confirmation with the rule, the next dates and the buttons ✅ / ✖️; it runs only after ✅ (the draft is dropped after a day). Tell the owner in one line to check it and press ✅; do not repeat the rule at length.'
          : 'The confirmation could not be sent now: the owner can confirm it in /scheduled (✅).')
      );
    }
    const { task, error } = newScheduledTask({ when, text, zone: zone || owner });
    if (error || !task) return `Not scheduled: ${error}.`;
    await this.store.put(`${SCHEDULED_PREFIX}${task.id}.json`, JSON.stringify(task));
    return `Scheduled ${task.id}: ${describeTask(this.i18n, task)}`;
  }

  public async scheduleList(): Promise<string> {
    const records = await this.scheduled.readAll();
    const zone = await this.ownerZone();
    const shown = records.filter((record) =>
      isSeries(record) ? !draftExpired(record, this.now()) : record.dueAt
    );
    if (!shown.length) return 'No scheduled tasks.';
    return shown
      .slice(0, LIMITS.LIST_ITEMS)
      .map((record) =>
        isSeries(record)
          ? describeSeries(this.i18n, record, zone, this.now())
          : describeTask(this.i18n, record)
      )
      .join('\n');
  }

  /** Cancel a one-off task or a whole series. */
  public async scheduleCancel({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    if (!(await this.store.get(`${SCHEDULED_PREFIX}${task}.json`)))
      return `No scheduled task ${task}.`;
    await this.store.delete(`${SCHEDULED_PREFIX}${task}.json`);
    return `Cancelled ${task}.`;
  }

  /** A change of a series' text and / or rule: kept as pending, and the owner gets ✅ / ✖️ to apply or drop it. */
  public async scheduleUpdate({
    id,
    text,
    repeat,
  }: {
    id?: string;
    text?: string;
    repeat?: Record<string, unknown>;
  }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      updateSeries(record, { text, repeat }, this.now(), zone)
    );
    if (result.error) return `Not changed: ${result.error}.`;
    const shown = await this.announceSeries(task);
    return shown
      ? `The change of ${task} waits for the owner's ✅ (sent with the new rule and dates); the series runs as before until then.`
      : `The change of ${task} waits for the owner's ✅ in /scheduled (the confirmation could not be sent now).`;
  }

  /** Skip the next occurrence of a series only. */
  public async scheduleSkip({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) => {
      const out = skipNext(record, this.now(), zone);
      return out.finished ? { ...out, delete: true } : out;
    });
    if (result.error) return `Not skipped: ${result.error}.`;
    if (result.deleted)
      return `Skipped ${result.skipped}; no occurrence was left, so the series was removed.`;
    const dueAt = String(result.record?.dueAt);
    return `Skipped ${result.skipped}; next ${dueAt} (${localWhen(this.i18n, dueAt, zone)} ${zone}).`;
  }

  /** Bring back a skipped occurrence: `date` (YYYY-MM-DD) or the nearest skipped one still ahead. */
  public async scheduleUnskip({ id, date }: { id?: string; date?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      unskipSeries(record, { date }, this.now(), zone)
    );
    if (result.error) return `Not brought back: ${result.error}.`;
    const record = result.record as ScheduledRecord;
    const next =
      record.state === 'active' && record.dueAt
        ? `; next ${record.dueAt} (${localWhen(this.i18n, record.dueAt, zone)} ${zone})`
        : ` (the series is ${record.state}: it runs once resumed)`;
    return `Brought back ${result.restored}${next}.`;
  }

  public async schedulePause({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const result = await this.scheduled.changeSeries(task, (record) => pauseSeries(record));
    return result.error ? `Not paused: ${result.error}.` : `Paused ${task}.`;
  }

  public async scheduleResume({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      resumeSeries(record, this.now(), zone)
    );
    if (result.error) return `Not resumed: ${result.error}.`;
    const dueAt = String(result.record?.dueAt);
    return `Resumed ${task}; next ${dueAt} (${localWhen(this.i18n, dueAt, zone)} ${zone}).`;
  }

  /** The project's log groups (Lambdas, ECS tasks, CodeBuild projects). */
  public async logGroups(): Promise<string> {
    const names = (
      await Promise.all(logGroupPrefixes().map((prefix) => this.logs.groups(prefix)))
    ).flat();
    return names.length ? names.join('\n') : 'No log groups.';
  }

  /**
   * Events of one project log group in a time window (default the last 30 min), optionally filtered, the newest
   * `limit` (default 100, at most 500), "HH:MM:SS message" in the owner's time zone.
   */
  public async logsRead({
    group,
    minutes,
    start,
    end,
    pattern,
    limit,
  }: {
    group?: string;
    minutes?: number;
    start?: string;
    end?: string;
    pattern?: string;
    limit?: number;
  } = {}): Promise<string> {
    const name = safeLogGroup(group);
    if (!name)
      return `Not a log group of the project (prefixes: ${logGroupPrefixes().join(', ')}).`;
    const window = logWindow({ minutes, start, end }, this.now());
    if (window.error !== undefined) return `Invalid time window: ${window.error}.`;
    const filter = String(pattern ?? '').trim();
    if (filter.length > PATTERN_MAX)
      return 'The filter pattern is too long (200 characters at most).';
    const count = Math.min(Math.max(Number(limit) || LIMITS.LOG_EVENTS, 1), LIMITS.LOG_EVENTS_MAX);
    // Newest first in effect (newestEvents): CloudWatch's order is oldest first and a query may stop early
    const newest = await newestEvents(
      (from, to) =>
        this.logs.filter({
          group: name,
          start: from,
          end: to,
          pattern: filter || undefined,
          limit: count,
        }),
      { start: window.start, end: window.end, limit: count }
    );
    const zone = this.zone.get();
    const lines = newest.map(
      (event) => `${logTime(event.timestamp, zone)} ${String(event.message ?? '').trimEnd()}`
    );
    const head = `${dataNote(`Log ${name}`)}\n${newest.length} event(s), ${logTime(window.start, zone)}-${logTime(window.end, zone)} ${zone}${filter ? `, filter ${JSON.stringify(filter)}` : ''}:`;
    if (!lines.length) return `${head}\n(no events)`;
    // The newest lines are the ones that matter: clip from the start
    let body = lines.join('\n');
    if (body.length > LIMITS.LOG_CHARS)
      body = `… (${body.length - LIMITS.LOG_CHARS} earlier characters)\n${body.slice(-LIMITS.LOG_CHARS)}`;
    return `${head}\n${body}`;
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
        clip(report, LIMITS.LOG_CHARS)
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
