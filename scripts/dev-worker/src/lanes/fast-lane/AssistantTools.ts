import { inject, injectable } from '../../di/decorators';
import { CloudWatchLogsClient } from '../../clients/aws/CloudWatchLogsClient';
import { StateStore } from '../../clients/aws/StateStore';
import { STATE_KEYS } from '../../constants/state';
import { Clock } from '../../core/Clock';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { OwnerTimeZone } from '../../services/chat/OwnerTimeZone';
import type { ProgressRecord } from '../../types/progress';
import { workerAsleepFromRead } from '../../utils/state/ProgressRecord';
import { projectConfig } from '../../utils/Project';
import { clipCounted } from '../../utils/telegram/TextClip';
import {
  dataNote,
  LIMITS,
  logGroupPrefixes,
  logTime,
  logWindow,
  newestEvents,
  safeLogGroup,
  safeName,
  withIndexLine,
  WRITE_MAX_CHARS,
} from '../../utils/fast-lane/ToolGuards';
import { HandOverService } from './tools/HandOverService';

const PATTERN_MAX = 200;

/**
 * The fast lane's tools over the project's AWS side (the MCP server of FastLaneTools calls them; the GitHub ones are
 * GitHubTools, the scheduled tasks ScheduleTools): the shared chat log and the worker's progress record, the worker's
 * memory and saved plans, and the project's CloudWatch logs. They run in the Lambda handler, not in the agent: the AWS
 * credentials stay in the handler, the agent only sees the results. The only writes are the worker's memory and plans,
 * directly while the worker sleeps (handed over otherwise). Log text is untrusted data: returned marked as such.
 */
@injectable()
export class AssistantTools {
  private readonly logger: Logger;
  private readonly memoryPrefix: string;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(CloudWatchLogsClient) private readonly logs: CloudWatchLogsClient,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Clock) private readonly clock: Clock,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('AssistantTools');
    const project = projectConfig();
    // Claude Code's memory project of the worker (memory/<project>/ in the state bucket): its working copy's path
    this.memoryPrefix = `${STATE_KEYS.MEMORY_PREFIX}${process.env.MEMORY_PROJECT ?? `-home-worker-${project.repoName}`}/`;
  }

  private now(): number {
    return this.clock.now();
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
      ? clipCounted(text, LIMITS.FILE_CHARS)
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
    return text ? clipCounted(text, LIMITS.MEMORY_CHARS) : `No memory file ${file}.`;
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
    return text ? clipCounted(text, LIMITS.PLAN_CHARS) : `No plan ${file}.`;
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
}
