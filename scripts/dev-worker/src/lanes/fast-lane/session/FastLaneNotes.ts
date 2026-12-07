import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { FAST_LANE } from '../../../constants/fastLane';
import { ONCALL } from '../../../constants/oncall';
import { STATE_KEYS } from '../../../constants/state';
import { BestEffort } from '../../../core/BestEffort';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { OncallRun, ProgressRecord } from '../../../types/progress';
import {
  oncallJobsPath,
  oncallReportSent,
  oncallRunsPath,
  type OncallJob,
  oncallNoteForFastLane,
  pickOncallRuns,
} from '../../../utils/workflows/Oncall';
import { projectConfig } from '../../../utils/Project';
import { lastEntryAt } from '../../../utils/state/ChatLogEntries';
import { laneDelta, syncNote } from '../../../utils/state/LaneSync';
import { FastLaneGitHub } from '../tools/FastLaneGitHub';
import { FastLaneSession } from './FastLaneSession';
import { FastLaneState } from './FastLaneState';

/**
 * The note in front of every prompt of the fast lane (built here, never by the model): the worker's real state from
 * its progress record, what the owner and the worker said since this lane's previous turn, the plan's lazy context
 * once per session, and the on-call reports that reached the chat since the fast lane last looked (run links only).
 */
@injectable()
export class FastLaneNotes {
  private readonly logger: Logger;
  private readonly repo: string;
  /** The project's on-call workflow; empty: no daily on-call, no reports to look for. */
  private readonly oncallWorkflow: string;
  private readonly memoryProject: string;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(FastLaneGitHub) private readonly github: FastLaneGitHub,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneNotes');
    const project = projectConfig();
    this.repo = project.repo;
    this.oncallWorkflow = project.oncallWorkflow;
    this.memoryProject = process.env.MEMORY_PROJECT ?? `-home-worker-${project.repoName}`;
  }

  private read<T>(reason: string, action: () => Promise<T>): Promise<T | undefined> {
    return this.bestEffort.run({ reason, service: 'S3', operation: 'getObject' }, action);
  }

  /** The worker note of the next prompt, or null when there is nothing to say. */
  public async workerNote(): Promise<string | null> {
    // A new session (none yet in this sandbox, or its process ended) gets the plan's lazy context once
    const fresh = !this.session.exists;
    const [content, progress, memoryIndex, planKeys] = await Promise.all([
      this.read('chat log read', () => this.store.get(STATE_KEYS.CHAT_LOG)),
      this.read('progress read', () => this.store.getJson<ProgressRecord>(STATE_KEYS.PROGRESS)),
      fresh
        ? this.read('memory index read', () =>
            this.store.get(`${STATE_KEYS.MEMORY_PREFIX}${this.memoryProject}/MEMORY.md`)
          )
        : null,
      fresh ? this.read('plans list', () => this.store.list(STATE_KEYS.PLANS_PREFIX)) : [],
    ]);
    const context = fresh
      ? {
          memoryIndex: memoryIndex ?? null,
          planTitles: (planKeys ?? [])
            .map((key) => key.slice(STATE_KEYS.PLANS_PREFIX.length))
            .filter((name) => name.endsWith('.md')),
        }
      : null;
    const timeZone = this.state.settings.timeZone;
    if (this.state.workerSeenAt === null)
      this.state.workerSeenAt = lastEntryAt(content ?? null, 'fast-lane') ?? '';
    const delta = laneDelta(content ?? null, {
      lane: 'fast-lane',
      after: this.state.workerSeenAt || null,
      timeZone,
    });
    if (delta.latest) this.state.workerSeenAt = delta.latest;
    const note = syncNote({
      lane: 'fast-lane',
      delta,
      progress: progress ?? null,
      timeZone,
      context,
    });
    // On-call reports since the fast lane last looked (the worker gets its own note with the artifacts)
    let oncall: string | null = null;
    try {
      oncall = await this.oncallNote();
    } catch (error) {
      this.logger.warn('on-call note failed', { error });
    }
    return [note, oncall].filter(Boolean).join('\n\n') || null;
  }

  /** The on-call job of a run sent its report (or its failure notice) to the chat. */
  private async oncallSent(runId: number): Promise<boolean> {
    const { jobs } = await this.github.getJson<{ jobs?: OncallJob[] }>(
      oncallJobsPath(this.repo, runId)
    );
    return oncallReportSent(jobs);
  }

  /**
   * The note about on-call reports that reached the owner's chat since the fast lane last looked (the on-call posts
   * through the bot, and Telegram does not deliver a bot's own messages to its webhook): run links and times only,
   * never the report's text. Null when there is nothing new.
   */
  private async oncallNote(): Promise<string | null> {
    if (!this.oncallWorkflow) return null;
    if (Date.now() - this.state.lastOncallCheck < ONCALL.CHECK_INTERVAL_MS) return null;
    this.state.lastOncallCheck = Date.now();
    const { workflow_runs: runs = [] } = await this.github.getJson<{ workflow_runs?: OncallRun[] }>(
      oncallRunsPath(this.repo, this.oncallWorkflow)
    );
    let reports: OncallRun[] = [];
    await this.store.updateJson<{ handled?: number[] }>(FAST_LANE.ONCALL_HANDLED_KEY, (current) => {
      const { picked, handled } = pickOncallRuns(runs, {
        handled: current?.handled ?? [],
        maxAgeMs: ONCALL.MAX_AGE_MS,
        max: ONCALL.REPORTS_MAX,
      });
      reports = picked;
      return { handled };
    });
    const sent: OncallRun[] = [];
    for (const run of reports) {
      const ok = await this.bestEffort.run(
        { reason: 'on-call run jobs read', service: 'GitHub', operation: 'GET jobs' },
        () => this.oncallSent(run.id)
      );
      if (ok) sent.push(run);
    }
    return oncallNoteForFastLane(sent, { timeZone: this.state.settings.timeZone });
  }
}
