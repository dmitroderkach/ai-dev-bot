import { inject, injectable } from '../../di/decorators';
import { CloudWatchLogsClient } from '../../clients/aws/CloudWatchLogsClient';
import { StateStore } from '../../clients/aws/StateStore';
import { STATE_KEYS } from '../../constants/state';
import { Clock } from '../../core/Clock';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { OwnerTimeZone } from '../../services/chat/OwnerTimeZone';
import { ProjectStore } from '../../services/projects/ProjectStore';
import type { ProgressRecord } from '../../types/progress';
import type { LogEvent } from '../../types/state';
import { workerAsleepFromRead } from '../../utils/state/ProgressRecord';
import { projectConfig } from '../../utils/Project';
import { isGone } from '../../utils/projects/ProjectRecords';
import { readDocument, type DocumentRequest } from '../../utils/fast-lane/DocumentReader';
import {
  logPlace,
  logText,
  readLogTail,
  windowArguments,
  type LogTail,
} from '../../utils/fast-lane/LogTail';
import { listPage, wholeNumber, type PageRequest } from '../../utils/fast-lane/TextPages';
import { UntrustedText } from '../../utils/fast-lane/UntrustedText';
import {
  dataNote,
  LIMITS,
  logGroupPrefixes,
  logWindow,
  windowTime,
  safeLogGroup,
  safeName,
  withIndexLine,
  WRITE_MAX_CHARS,
} from '../../utils/fast-lane/ToolGuards';
import { FastLaneState } from './session/FastLaneState';
import { HandOverService } from './tools/HandOverService';

const PATTERN_MAX = 200;
const SECOND_MS = 1000;

/**
 * The fast lane's tools over the project's AWS side (the MCP server of FastLaneTools calls them; the GitHub ones are
 * GitHubTools, the scheduled tasks ScheduleTools): the shared chat log and the worker's progress record, the worker's
 * memory and saved plans, the list of side projects, and the project's CloudWatch logs. They run in the Lambda handler, not in the agent: the AWS
 * credentials stay in the handler, the agent only sees the results. The only writes are the worker's memory and plans,
 * directly while the worker sleeps (handed over otherwise). Long texts and lists come by pages (TextPages.ts). Log text is
 * untrusted data: returned as UntrustedText, which only the isolated analyst reads.
 */
@injectable()
export class AssistantTools {
  private readonly logger: Logger;
  private readonly memoryPrefix: string;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(CloudWatchLogsClient) private readonly logs: CloudWatchLogsClient,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(ProjectStore) private readonly projects: ProjectStore,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(FastLaneState) private readonly state: FastLaneState,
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

  /** The last N lines of the conversation both lanes write (state/chat-log.jsonl); `offset`: older ones. */
  public async chatLog({
    lines,
    offset,
  }: { lines?: number; offset?: number } = {}): Promise<string> {
    const text = (await this.store.get(STATE_KEYS.CHAT_LOG)) ?? '';
    const all = text.trim().split('\n').filter(Boolean);
    if (!all.length) return '(the chat log is empty)';
    const perPage = wholeNumber(lines, {
      fallback: LIMITS.CHAT_LINES,
      min: 1,
      max: LIMITS.CHAT_LINES_MAX,
    });
    return listPage(all, { what: 'chat log lines', offset, perPage, newest: true });
  }

  /** One of the worker's own texts in the state bucket, by pages (`missing`: the answer when there is none). */
  private async readText(
    key: string,
    request: DocumentRequest,
    { what, missing, chars }: { what: string; missing: string; chars?: number }
  ): Promise<string> {
    const text = await this.store.get(key);
    return text ? readDocument(text, request, { what, chars }) : missing;
  }

  /** What the long-running worker is doing now (state/progress.json), or that it has no record. */
  public progress(request: PageRequest = {}): Promise<string> {
    return this.readText(STATE_KEYS.PROGRESS, request, {
      what: 'progress record',
      missing: '(no progress record: the worker has not written one)',
    });
  }

  /** The memory index (MEMORY.md): one line per memory. */
  public memoryIndex(request: PageRequest = {}): Promise<string> {
    return this.readText(`${this.memoryPrefix}MEMORY.md`, request, {
      what: 'MEMORY.md',
      missing: '(no memory index)',
    });
  }

  public async memoryRead({
    name,
    ...request
  }: { name?: string } & DocumentRequest): Promise<string> {
    const file = safeName(name);
    if (!file) return 'Invalid memory file name.';
    return this.readText(`${this.memoryPrefix}${file}`, request, {
      what: file,
      missing: `No memory file ${file}.`,
      chars: LIMITS.MEMORY_CHARS,
    });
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

  public async plansList({ offset }: { offset?: number } = {}): Promise<string> {
    const keys = await this.store.list(STATE_KEYS.PLANS_PREFIX);
    const names = keys.map((key) => key.slice(STATE_KEYS.PLANS_PREFIX.length)).filter(Boolean);
    if (!names.length) return '(no saved plans)';
    return listPage(names, { what: 'saved plans', offset, perPage: LIMITS.LIST_NAMES });
  }

  public async planRead({
    name,
    ...request
  }: { name?: string } & DocumentRequest): Promise<string> {
    const file = safeName(name);
    if (!file) return 'Invalid plan name.';
    return this.readText(`${STATE_KEYS.PLANS_PREFIX}${file}`, request, {
      what: file,
      missing: `No plan ${file}.`,
    });
  }

  /** The owner's side projects (`/projects`): their records only, never their files. */
  public async projectsList({ offset }: { offset?: number } = {}): Promise<string> {
    const now = Date.now();
    const records = (await this.projects.list()).filter((record) => !isGone(record, now));
    if (!records.length) return '(no side projects)';
    const lines = records.map(({ name, title, description, state, updatedAt, expiresAt }) =>
      [
        `${name}: ${title}`,
        state === 'draft' ? `draft until ${expiresAt}` : state,
        `changed ${updatedAt}`,
        description,
      ]
        .filter(Boolean)
        .join(' · ')
    );
    return listPage(lines, { what: 'side projects', offset, perPage: LIMITS.LIST_NAMES });
  }

  /** The project's log groups (Lambdas, ECS tasks, CodeBuild projects). */
  public async logGroups({ offset }: { offset?: number } = {}): Promise<string> {
    const names = (
      await Promise.all(logGroupPrefixes().map((prefix) => this.logs.groups(prefix)))
    ).flat();
    if (!names.length) return 'No log groups.';
    return listPage(names, { what: 'log groups', offset, perPage: LIMITS.LIST_NAMES });
  }

  /**
   * Events of one project log group in a time window (default the last 30 min), optionally filtered: the whole window up
   * to the bounds of one reading (LIMITS.LOG_*), its newest part when it holds more, or only the newest `limit`;
   * "HH:MM:SS message" in the owner's time zone, for the isolated analyst.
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
  } = {}): Promise<string | UntrustedText> {
    const name = safeLogGroup(group);
    if (!name)
      return `Not a log group of the project (prefixes: ${logGroupPrefixes().join(', ')}).`;
    const window = logWindow({ minutes, start, end }, this.now());
    if (window.error !== undefined) return `Invalid time window: ${window.error}.`;
    const filter = String(pattern ?? '').trim();
    if (filter.length > PATTERN_MAX)
      return 'The filter pattern is too long (200 characters at most).';
    const wanted = limit
      ? wholeNumber(limit, { fallback: 1, min: 1, max: LIMITS.LOG_EVENTS_MAX })
      : undefined;
    const readMs = Math.min(LIMITS.LOG_READ_MS, this.state.toolTimeLeft(this.now()));
    const until = this.now() + readMs;
    const tail = await readLogTail(
      (slice, room) =>
        this.logs.filter({
          group: name,
          ...slice,
          pattern: filter || undefined,
          limit: room.events,
          chars: room.chars,
          until,
        }),
      window,
      {
        events: LIMITS.LOG_EVENTS_MAX,
        chars: LIMITS.LOG_READ_CHARS,
        enough: wanted,
        until,
      },
      () => this.now()
    );
    const events = wanted ? tail.events.slice(-wanted) : tail.events;
    // The caller wanted no more than the newest, and there are (or may be) older ones
    const newestOnly =
      events.length === wanted && (tail.events.length > events.length || !tail.complete);
    const zone = this.zone.get();
    const time = windowTime(window, zone);
    const head = `${events.length} event(s), ${time(window.start)}-${time(window.end)} ${zone}${filter ? `, filter ${JSON.stringify(filter)}` : ''}`;
    const note = [`${head}.`, ...this.logGaps(window, tail, newestOnly ? events[0] : null)].join(
      ' '
    );
    if (!events.length) return `Log ${name}: ${note}`;
    const log = logText(events, time);
    return new UntrustedText(`log ${name}`, log.text, {
      newest: true,
      intro: `${dataNote(`Log ${name}`)}\n${head}:`,
      note,
      place: (range) => logPlace(log, range, time),
    });
  }

  /** What of the window asked for was not read, and the window to ask for next (times only). */
  private logGaps(
    window: { start: number; end: number; cut?: number },
    tail: LogTail,
    oldestWanted: LogEvent | null
  ): string[] {
    const gaps: string[] = [];
    // The newest `limit` were asked for: the older ones, from the same moment on (events may share it)
    if (oldestWanted)
      gaps.push(
        `Only the newest events asked for; the older ones: ${windowArguments(window.start, oldestWanted.timestamp)}.`
      );
    else if (!tail.complete)
      gaps.push(
        `NOT read: the window's older part (one call reads at most ${LIMITS.LOG_EVENTS_MAX} events, ${LIMITS.LOG_READ_CHARS} characters or ${LIMITS.LOG_READ_MS / SECOND_MS} s; a filter pattern or a shorter window reads less). To read it, call the tool again with ${windowArguments(window.start, tail.from - 1)}.`
      );
    if (window.cut !== undefined)
      gaps.push(
        `NOT read: before the last 24 h of the window (the most one call takes): ${windowArguments(window.cut, window.start)}.`
      );
    return gaps;
  }
}
