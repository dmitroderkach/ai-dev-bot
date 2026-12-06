import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/StateStore';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { WORKER, WORKER_KEYS } from '../../constants/worker';
import { CHAT_LOG_KEY } from '../../services/ChatLog';
import { Interactions } from '../../services/Interactions';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { laneDelta, lastEntryAt, progressRecord, syncNote } from '../../utils/SessionState';
import { WorkerState } from './WorkerState';

type ProgressRecord = ReturnType<typeof progressRecord>;
type WorkerProcessState = NonNullable<Parameters<typeof progressRecord>[0]['worker']>;

/**
 * What the worker tells the others about itself, all best effort: the activity record for dev-bot's idle watchdog
 * (last answer, turn running, stopping), the progress record for the fast lane ("how is it going", routing by the worker's
 * state), and the fast lane's exchanges since the previous turn (a note for Claude). Writes of each record run one
 * after another, so an older state never lands after a newer one.
 */
@injectable()
export class WorkerActivity {
  private activityWrites: Promise<void> = Promise.resolve();
  private progressWrites: Promise<void> = Promise.resolve();
  private progressTimer: NodeJS.Timeout | null = null;
  private readonly progressDebounceMs: number;
  private lastProgressBody = '';
  /** The chat log time up to which the fast lane's exchanges are known to the session (null until first read). */
  private fastLaneSeenAt: string | null = null;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config
  ) {
    this.progressDebounceMs = config.number('PROGRESS_DEBOUNCE_MS', WORKER.PROGRESS_DEBOUNCE_MS);
  }

  /** Tell the watchdog when the last answer went out, whether a turn runs and whether the worker is stopping. */
  public publishActivity(turnActive: boolean): void {
    const body = JSON.stringify({
      lastAnswerAt: this.state.lastAnswerAt,
      turnActive,
      stopping: this.state.stopping,
    });
    this.activityWrites = this.activityWrites.then(async () => {
      await this.bestEffort.run(
        { reason: 'activity record', service: 'S3', operation: 'putObject' },
        () => this.store.put(WORKER_KEYS.ACTIVITY, body)
      );
    });
  }

  /** The progress record now. */
  public currentProgress(): ProgressRecord {
    const { state } = this;
    return progressRecord({
      purpose: state.turnPurpose,
      step: state.currentStep,
      steps: state.turn?.steps ?? 0,
      // With the task id (the fast lane's /background stops one) and the command (the PRs / runs it waits on)
      backgroundTasks: [...state.backgroundTasks].map(([id, task]) => ({
        ...task,
        id,
        command: state.recordedTasks.get(id)?.command ?? undefined,
      })),
      lastAnswerAt: state.lastAnswerAt,
      turnActive: Boolean(state.turn),
      worker: state.workerState as WorkerProcessState,
      awaitingAnswer: Boolean(this.interactions.getTextTarget()),
      agents: state.runningAgents().map(([, agent]) => agent),
      viewing: state.viewing
        ? {
            id: state.viewing.taskId,
            description: state.agents.get(state.viewing.taskId)?.description,
          }
        : null,
    });
  }

  /** Upload the record (after the uploads before it); skipped when only its time changed, unless `force`. */
  public uploadProgress(record: ProgressRecord, { force = false } = {}): Promise<void> {
    const { updatedAt, ...content } = record;
    const body = JSON.stringify(content);
    if (body === this.lastProgressBody && !force) return this.progressWrites;
    this.lastProgressBody = body;
    this.progressWrites = this.progressWrites.then(async () => {
      await this.bestEffort.run(
        { reason: 'progress record', service: 'S3', operation: 'putObject' },
        () => this.store.put(WORKER_KEYS.PROGRESS, JSON.stringify({ updatedAt, ...content }))
      );
    });
    return this.progressWrites;
  }

  /** Write the progress record soon (debounced; only when it changed). */
  public scheduleProgress(): void {
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      void this.uploadProgress(this.currentProgress());
    }, this.progressDebounceMs);
    this.progressTimer.unref?.();
  }

  /** Write the progress record at once (the worker's start and stop: the fast lane routes by them). */
  public writeProgressNow(): Promise<void> {
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = null;
    return this.uploadProgress(this.currentProgress());
  }

  /**
   * The worker note with what the owner and the fast lane said since the previous turn, or null. The cursor starts at
   * the worker's own last line in the log (what it saw before this run).
   */
  public async fastLaneNote(): Promise<string | null> {
    const content = await this.store.get(CHAT_LOG_KEY);
    if (this.fastLaneSeenAt === null) this.fastLaneSeenAt = lastEntryAt(content, 'worker') ?? '';
    const delta = laneDelta(content, {
      lane: 'worker',
      after: this.fastLaneSeenAt || null,
      timeZone: this.zone.get(),
    });
    if (delta.latest) this.fastLaneSeenAt = delta.latest;
    return syncNote({ lane: 'worker', delta });
  }
}
