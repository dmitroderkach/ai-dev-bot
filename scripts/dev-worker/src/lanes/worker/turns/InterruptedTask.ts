import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import {
  continuationDue,
  isContinuationMessage,
  LimitContinuationStore,
  queueing,
  recordLimit,
} from '../../../services/limits/LimitContinuationStore';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import type { IncomingMessage } from '../../../types/chat';
import type { LimitContinuation } from '../../../types/limits';
import type { InlineKeyboard } from '../../../types/telegram';
import { effectiveReset, type ClaudeLimit } from '../../../utils/claude/ClaudeLimits';
import { prefixCallbacks } from '../../../utils/fast-lane/FastLaneCallbacks';
import { newTaskId } from '../../../utils/schedule/ScheduledRecords';
import { callbackData } from '../../../utils/telegram/TelegramFormat';
import { RateLimits } from './RateLimits';
import { WorkerState } from '../session/WorkerState';

const MS_PER_SECOND = 1000;

/** The line of a turn the limit refused when its task continues by itself, with "✖️ Don't continue". */
export interface ContinuationLine {
  text: string;
  keyboard: InlineKeyboard;
}

/** An ISO time without its milliseconds, as the scheduled task records keep them. */
const isoSeconds = (seconds: number): string =>
  new Date(seconds * MS_PER_SECOND).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * The owner's task Claude's plan limit interrupted, continued by itself after the reset (docs/DEV_WORKER.md, "Claude
 * plan limits"). When a limit refuses a shown owner turn, the continuation is active: while the worker runs it
 * continues the task itself RESUME_MARGIN after the reset; a worker that stops before that (the idle stop, /down, any
 * orderly stop) leaves a one-off scheduled task for SCHEDULE_MARGIN after the reset (visible in /scheduled; it starts
 * the sleeping worker). The record both lanes share (services/limits/LimitContinuationStore) keeps the owner's messages
 * sent meanwhile; they go to Claude with the continuation, after its note, in one turn. "✖️ Don't continue" (a fast
 * lane button) cancels it.
 *
 * Env: LIMIT_RESUME_MARGIN_SECONDS (the integration tests set it).
 */
@injectable()
export class InterruptedTask {
  private readonly logger: Logger;
  private readonly resumeMarginSeconds: number;
  /** The active record this run knows of (read at start or written here); the fast lane may change it meanwhile. */
  private known: LimitContinuation | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Sends the continuation to Claude (MessageDelivery.continueAfterLimit), set once by the lane. */
  public onResume: (queue: IncomingMessage[]) => Promise<void> = async () => {
    this.logger.warn('no continuation delivery set');
  };

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(LimitContinuationStore) private readonly store: LimitContinuationStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('InterruptedTask');
    this.resumeMarginSeconds = config.number(
      'LIMIT_RESUME_MARGIN_SECONDS',
      LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS
    );
  }

  /**
   * At start: the continuation an earlier run left active is this run's to continue. Its limit still lasts: this run
   * knows it (the owner's messages are queued, not refused by Claude) and continues the task after the reset. The limit
   * is over: its scheduled task (the message that may have started this run) continues it, or, with none, this run at
   * once.
   */
  public async load(): Promise<void> {
    const record = await this.store.read();
    this.known = record?.state === 'active' ? record : null;
    if (!this.known) return;
    const lasts = queueing(this.known);
    if (lasts) this.limits.restore(recordLimit(this.known));
    if (lasts || !this.known.taskId) this.arm(this.resumeAt(this.known));
  }

  /**
   * A shown owner turn the plan limit refused after `steps` tool steps: its continuation is active (this run continues
   * it after the reset) and the chat line says so, with "✖️ Don't continue". Null when it cannot continue by itself (the
   * reset is unknown, or the record could not be written): the turn gets the plain limit line.
   */
  public async onRefusedTurn(steps: number): Promise<ContinuationLine | null> {
    const limit = this.limits.current();
    const reset = effectiveReset(limit);
    if (!limit || !reset) return null;
    // An earlier refusal of this limit already made it active: kept, with its queue
    let record: LimitContinuation | null = queueing(this.known) ? this.known : null;
    if (!record) {
      record = await this.activate(limit, reset, steps);
      if (!record) return null;
    }
    this.known = record;
    return {
      text: `${this.text.refusedLine(limit, { continuing: true })}${this.text.continueLine(steps, record.resetsAt)}${this.limits.sleepNotice()}`,
      keyboard: prefixCallbacks({
        inline_keyboard: [
          [
            {
              text: this.i18n.t('worker.limitDontContinue'),
              callback_data: callbackData(LIMIT_CONTINUATION.CALLBACK, String(record.resetsAt)),
            },
          ],
        ],
      }),
    };
  }

  /** The record of a new continuation, written, and its in-process continuation armed; null when the write failed. */
  private async activate(
    limit: ClaudeLimit,
    reset: number,
    steps: number
  ): Promise<LimitContinuation | null> {
    const record: LimitContinuation = {
      state: 'active',
      limitType: limit.type,
      resetsAt: limit.resetsAt ?? reset,
      ...(limit.approximate ? { approximate: true } : {}),
      continueAt: reset + this.resumeMarginSeconds,
      taskId: null,
      steps,
      createdAt: new Date().toISOString(),
      queue: [],
    };
    const written = await this.bestEffort.run(
      { reason: 'limit continuation', service: 'S3', operation: 'putObject' },
      async () => {
        await this.store.save(record);
        return true;
      }
    );
    if (!written) return null;
    this.logger.info(`the interrupted task continues at ${isoSeconds(record.continueAt)}`);
    this.arm(record.continueAt);
    return record;
  }

  /**
   * The worker stops (the idle stop, /down, any orderly stop) while the continuation is active: a one-off scheduled task
   * continues it SCHEDULE_MARGIN after the reset (after now, when the reset has passed). The margin keeps it from
   * arriving before the stop is over: dev-bot then hands it to the next start as any message sent while the worker
   * stops.
   *
   * "✖️ Don't continue" may come at any moment of it (the fast lane marks the record cancelled and removes the task id
   * it finds there): the task's id goes into the record first (a conditional write: none once cancelled), then the task
   * is written, then the record is read again and the task removed if it was cancelled meanwhile. Whatever the order,
   * a cancelled continuation ends with no task.
   */
  public async scheduleAtStop(): Promise<void> {
    this.clear();
    if (!this.known) return;
    const record = await this.store.read();
    this.known = null;
    if (record?.state !== 'active') return;
    if (record.taskId) {
      this.logger.info(`the scheduled task ${record.taskId} continues the interrupted task`);
      return;
    }
    const now = Date.now();
    const from = Math.max(
      effectiveReset(recordLimit(record)) ?? record.resetsAt,
      Math.floor(now / MS_PER_SECOND)
    );
    const continueAt = from + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS;
    const taskId = newTaskId(now, Math.random);
    if (!(await this.store.reserveTask(taskId, continueAt))) {
      this.logger.info('cancelled or continued before the stop wrote its task: no task');
      return;
    }
    try {
      await this.scheduled.add({
        id: taskId,
        dueAt: isoSeconds(continueAt),
        timeZone: this.zone.get(),
        text: this.i18n.t('worker.limitScheduledTask'),
        createdAt: isoSeconds(Math.floor(now / MS_PER_SECOND)),
      });
    } catch (error) {
      // No task: the record without its id again, so the next run continues the task itself
      await this.bestEffort.run(
        { reason: 'limit continuation task released', service: 'S3', operation: 'putObject' },
        () => this.store.releaseTask(taskId)
      );
      throw error;
    }
    const after = await this.store.read();
    if (after?.state !== 'active' || after.taskId !== taskId) {
      this.logger.info(
        `${after?.state ?? 'gone'} while the stop wrote its task: ${taskId} removed`
      );
      await this.bestEffort.run(
        { reason: 'limit continuation task removed', service: 'S3', operation: 'deleteObject' },
        () => this.store.removeTask(taskId)
      );
      return;
    }
    this.logger.info(
      `the interrupted task continues by the scheduled task ${taskId} at ${isoSeconds(continueAt)}`
    );
  }

  /**
   * The owner's message while the limit lasts: kept for the continuation, and the owner gets only "📥 Queued" (true).
   * False when nothing continues (none planned, "✖️ Don't continue" pressed, the queue full): the limit line then.
   */
  public async queue(message: IncomingMessage): Promise<boolean> {
    if (!this.known) return false;
    const record = await this.store.enqueue(message);
    if (!record) {
      this.known = null;
      return false;
    }
    this.known = record;
    await this.chat.say(this.text.queuedLine(record.continueAt));
    return true;
  }

  /**
   * Before an owner's message is delivered: the scheduled task that continues the interrupted task is handled here
   * (true: its own text never goes to Claude); a continuation whose limit is over runs first (false: the message
   * follows it).
   */
  public async beforeDelivery(message: IncomingMessage): Promise<boolean> {
    const scheduled = String(message.message_id ?? '').startsWith(
      LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX
    );
    if (!this.known && !scheduled) return false;
    const record = await this.store.read();
    this.known = record?.state === 'active' ? record : null;
    if (isContinuationMessage(record, message)) {
      if (record?.state === 'active') await this.resume();
      else this.logger.info(`the scheduled continuation came when it was ${record?.state}`);
      return true;
    }
    if (continuationDue(record)) await this.resume();
    return false;
  }

  /** When a running worker continues the record's task (unix seconds): the reset and its margin. */
  private resumeAt(record: LimitContinuation): number {
    return (effectiveReset(recordLimit(record)) ?? record.resetsAt) + this.resumeMarginSeconds;
  }

  /** The in-process continuation at `continueAt` (unix seconds; at once when it has passed). */
  private arm(continueAt: number): void {
    this.clear();
    const delay = Math.max(0, continueAt * MS_PER_SECOND - Date.now());
    this.timer = setTimeout(() => void this.resumeAtReset(), delay);
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The reset has come: the task continues (unless the owner pressed "✖️ Don't continue" or the worker stops). */
  private async resumeAtReset(): Promise<void> {
    this.timer = null;
    if (this.state.stopReason) return;
    try {
      await this.resume();
    } catch (error) {
      await this.failures.critical({
        what: 'failure.limitContinuation',
        service: 'Worker',
        operation: 'continueAfterLimit',
        error,
      });
    }
  }

  /** Claim the active record and send Claude the continuation with the queued messages. */
  private async resume(): Promise<void> {
    this.clear();
    const record = await this.store.claim();
    this.known = null;
    if (!record) {
      this.logger.info('nothing to continue: cancelled, or it already ran');
      return;
    }
    const count = record.queue.length;
    this.logger.info(`the interrupted task continues with ${count} queued message(s)`);
    await this.chat.say(
      count
        ? this.i18n.plural('worker.limitResumedQueued', count)
        : this.i18n.t('worker.limitResumed')
    );
    await this.onResume(record.queue);
  }
}
