import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { WORKER_KEYS } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { Interactions } from '../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import {
  backgroundRestoreHtml,
  backgroundRestoreKeyboard,
} from '../../../utils/background/BackgroundKeyboards';
import {
  type BackgroundRecord,
  backgroundRecord,
  restoreNote,
  type LiveTask,
} from '../../../utils/background/BackgroundRecords';
import { ClaudeInput } from '../session/ClaudeInput';
import { TurnTracker } from '../turns/TurnTracker';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerState } from '../session/WorkerState';
import { elapsedText } from '../turns/WorkerText';
import { ownerReason } from '../../../utils/OwnerErrorText';

/** A live task as the SDK lists it (`background_tasks_changed`). */
export interface SdkTask extends LiveTask {
  task_id: string;
  task_type: string;
  run_id?: string;
  ambient?: boolean;
  parent_task_id?: string;
}

/** A restore offer waiting for the owner's buttons. */
interface RestoreOffer {
  records: BackgroundRecord[];
  taskIds: string[];
  picked: Set<number>;
  messageId: number | null;
}

/**
 * The session's background tasks (shell commands, subagents): `/background`, their records in S3 while they run (so
 * the next run can offer to restore what a stop or a crash cut off), the restore offer with its buttons, and stopping
 * one task (the fast lane's /background button).
 */
@injectable()
export class BackgroundTasks {
  private readonly logger: Logger;
  private recordWrites: Promise<void> = Promise.resolve();
  private readonly offers = new Map<string, RestoreOffer>();

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(ClaudeInput) private readonly input: ClaudeInput,
    @inject(TurnTracker) private readonly turns: TurnTracker,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('BackgroundTasks');
  }

  /** The SDK's list of live tasks changed. */
  public onTasksChanged(tasks: SdkTask[]): void {
    const previous = this.state.backgroundTasks;
    this.state.backgroundTasks = new Map(
      tasks.map((task) => [
        task.task_id,
        {
          // local_bash → bash, local_agent → agent
          type: `${task.task_type.replace(/^local_/, '')}${task.subagent_type ? ` (${task.subagent_type})` : ''}`,
          description: task.description ?? '',
          since: previous.get(task.task_id)?.since ?? Date.now(),
        },
      ])
    );
    this.syncRecords(tasks);
    this.activity.scheduleProgress();
  }

  /** Record new live background tasks in S3 and drop the finished ones (tasks of the main thread only). */
  private syncRecords(tasks: SdkTask[]): void {
    const { state } = this;
    // Stopping: the tasks die with the worker and stay recorded, to be offered for restoring at the next start
    if (state.stopping) return;
    const live = tasks.filter((task) => !task.ambient && !task.parent_task_id);
    const liveIds = new Set(live.map((task) => task.task_id));
    for (const task of live) {
      if (state.recordedTasks.has(task.task_id)) continue;
      const start = state.taskStarts.get(task.task_id) as
        | { tool_use_id?: string; task_type?: string; description?: string; prompt?: string }
        | undefined;
      let call = start?.tool_use_id ? state.toolCalls.get(start.tool_use_id) : undefined;
      // A shell task without its tool_use id: the newest background call with the same description
      call ??= [...state.toolCalls.values()]
        .reverse()
        .find((c) => c.input?.run_in_background && c.input?.description === task.description);
      const record = backgroundRecord(task, {
        start,
        call: call as { name?: string; input?: Record<string, string | undefined> } | undefined,
        purpose: state.turnPurpose,
        sessionId: state.meta?.sessionId,
      });
      state.recordedTasks.set(task.task_id, record);
      this.queueRecordWrite(task.task_id, record);
    }
    for (const id of [...state.recordedTasks.keys()]) {
      if (liveIds.has(id)) continue;
      state.recordedTasks.delete(id);
      this.queueRecordWrite(id, null);
    }
  }

  /** Write (record) or delete (null) the S3 record of a task, one write after another. */
  private queueRecordWrite(taskId: string, record: BackgroundRecord | null): void {
    const key = `${WORKER_KEYS.BACKGROUND_PREFIX}${taskId}.json`;
    this.recordWrites = this.recordWrites.then(async () => {
      await this.bestEffort.run(
        {
          reason: 'background task record',
          service: 'S3',
          operation: record ? 'putObject' : 'deleteObject',
        },
        async () => {
          if (record) await this.store.put(key, JSON.stringify(record));
          else await this.store.delete(key);
        }
      );
    });
  }

  /** The session ended with its Claude Code process: its tasks are gone; offer the recorded ones for restoring. */
  public onSessionLost(): void {
    this.state.backgroundTasks = new Map();
    const lost = [...this.state.recordedTasks.values()];
    this.state.recordedTasks.clear();
    if (lost.length)
      void this.offerRestore(
        lost,
        lost.map((record) => record.taskId ?? '')
      );
  }

  /** Records of the background tasks of earlier runs, with their keys. */
  public async saved(): Promise<(BackgroundRecord & { key: string })[]> {
    const records: (BackgroundRecord & { key: string })[] = [];
    for (const key of await this.store.list(WORKER_KEYS.BACKGROUND_PREFIX)) {
      try {
        const record = await this.store.getJson<BackgroundRecord>(key);
        if (record) records.push({ ...record, key });
      } catch (error) {
        this.logger.warn(`background record ${key} unreadable`, { error });
      }
    }
    return records.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  }

  /** Show tasks that ended unfinished, with buttons to restore all, some or none of them. */
  public async offerRestore(records: BackgroundRecord[], taskIds: string[]): Promise<void> {
    const id = this.interactions.newPendingId();
    const offer: RestoreOffer = { records, taskIds, picked: new Set(), messageId: null };
    this.offers.set(id, offer);
    const sent = await this.bestEffort.run(
      { reason: 'restore offer', service: 'Telegram', operation: 'sendMessage' },
      () =>
        this.chat.sayHtml(
          backgroundRestoreHtml(this.i18n, records, { timeZone: this.zone.get() }),
          backgroundRestoreKeyboard(this.i18n, id, records)
        )
    );
    offer.messageId = sent?.message_id ?? null;
  }

  /** A button of a restore offer: toggle a task, or decide (picked / all / none). */
  public async onRestoreButton(messageId: number, id: string, value: string): Promise<void> {
    const offer = this.offers.get(id);
    if (!offer) {
      await this.chat.editButtons(messageId);
      await this.chat.say(this.i18n.t('worker.questionStale'));
      return;
    }
    const zone = this.zone.get();
    if (/^\d+$/.test(value)) {
      const index = Number(value);
      if (offer.picked.has(index)) offer.picked.delete(index);
      else if (index < offer.records.length) offer.picked.add(index);
      await this.chat.editHtml(
        messageId,
        backgroundRestoreHtml(this.i18n, offer.records, { picked: offer.picked, timeZone: zone }),
        backgroundRestoreKeyboard(this.i18n, id, offer.records, offer.picked)
      );
      return;
    }
    if (value === 'all') offer.records.forEach((_, i) => offer.picked.add(i));
    if (value === 'none') offer.picked.clear();
    if (value === 'picked' && !offer.picked.size) return;
    this.offers.delete(id);
    const chosen = offer.records.filter((_, i) => offer.picked.has(i));
    await this.chat.editHtml(
      messageId,
      backgroundRestoreHtml(this.i18n, offer.records, {
        picked: offer.picked,
        decision: chosen.length ? 'restore' : 'none',
        timeZone: zone,
      })
    );
    // The offered records are settled: the restored tasks are recorded again when they start
    for (const taskId of offer.taskIds) this.queueRecordWrite(taskId, null);
    if (!chosen.length) return;
    this.state.turnPurpose = [
      ...new Set(chosen.map((record) => record.purpose).filter(Boolean)),
    ].join('\n---\n');
    const note = restoreNote(chosen);
    if (this.state.turn) {
      this.input.send(note, 'next');
    } else {
      this.input.send(note);
      this.turns.ensureTurn();
    }
  }

  /** `/background`: the session's background tasks, answered without a Claude turn. */
  public async report(): Promise<void> {
    const tasks = this.state.backgroundTasks;
    const lines = [this.i18n.t(this.state.turn ? 'worker.claudeBusy' : 'worker.claudeFree')];
    if (!tasks.size) {
      lines.push(this.i18n.t('worker.noBackgroundTasks'));
    } else {
      lines.push(this.i18n.t('worker.backgroundTasks', { count: tasks.size }));
      let n = 0;
      for (const task of tasks.values()) {
        lines.push(
          `${++n}. ${task.type} · ${task.description || this.i18n.t('worker.noDescription')} · ${elapsedText(task.since)}`
        );
      }
    }
    await this.chat.say(lines.join('\n'));
  }

  /** Stop one background task of the session (the fast lane's /background button); one line in the chat. */
  public async stop(taskId: string): Promise<void> {
    const task = this.state.backgroundTasks.get(taskId);
    const session = this.state.session;
    if (!task || !session) {
      await this.chat.say(this.i18n.t('worker.backgroundTaskGone'));
      return;
    }
    try {
      await session.stopTask(taskId);
      this.logger.info(`background task ${taskId} stopped by the owner (fast lane)`);
      await this.chat.say(
        this.i18n.t('worker.backgroundTaskStopped', { name: task.description || task.type })
      );
    } catch (error) {
      this.logger.warn('stop task failed', { error });
      await this.chat.say(
        this.i18n.t('worker.backgroundTaskStopFailed', { reason: ownerReason(this.i18n, error) })
      );
    }
  }
}
