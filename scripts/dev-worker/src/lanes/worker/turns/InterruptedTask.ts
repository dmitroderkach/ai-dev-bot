import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { WORKER } from '../../../constants/worker';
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
import type { ContinuationMode, LimitContinuation } from '../../../types/limits';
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
 * plan limits"). When a limit refuses a shown owner turn, the worker either waits for the reset in-process (it resets
 * at least LIMIT_WAIT_BUFFER_SECONDS before the idle stop: the worker stays up and continues RESUME_MARGIN after it)
 * or schedules a one-off task for SCHEDULE_MARGIN after the reset (visible in /scheduled; it starts the sleeping
 * worker). The record both lanes share (services/limits/LimitContinuationStore) keeps the owner's messages sent
 * meanwhile; they go to Claude with the continuation, after its note, in one turn. "✖️ Don't continue" (a fast lane
 * button) cancels it.
 *
 * Env: IDLE_TIMEOUT_SECONDS, LIMIT_WAIT_BUFFER_SECONDS, LIMIT_RESUME_MARGIN_SECONDS (the integration tests shorten
 * them).
 */
@injectable()
export class InterruptedTask {
  private readonly logger: Logger;
  private readonly idleMs: number;
  private readonly bufferMs: number;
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
    this.idleMs =
      config.number('IDLE_TIMEOUT_SECONDS', WORKER.IDLE_TIMEOUT_SECONDS) * MS_PER_SECOND;
    this.bufferMs =
      config.number('LIMIT_WAIT_BUFFER_SECONDS', WORKER.LIMIT_WAIT_BUFFER_SECONDS) * MS_PER_SECOND;
    this.resumeMarginSeconds = config.number(
      'LIMIT_RESUME_MARGIN_SECONDS',
      LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS
    );
  }

  /**
   * At start: the continuation an earlier run left active. Its limit still lasts: this run knows it (the owner's
   * messages are queued, not refused by Claude); one that waits in-process is waited for again.
   */
  public async load(): Promise<void> {
    const record = await this.store.read();
    this.known = record?.state === 'active' ? record : null;
    if (!this.known) return;
    if (queueing(this.known)) this.limits.restore(recordLimit(this.known));
    if (this.known.mode === 'wait') this.arm(this.known.continueAt);
  }

  /** The worker waits in-process for the reset: it stays up (no idle stop) until the task continues. */
  public waiting(): boolean {
    return this.timer !== null;
  }

  /**
   * Wait in-process or schedule: the reset comes at least the buffer before the idle stop (IDLE_TIMEOUT_SECONDS after
   * the refused turn or the owner's last message, whichever is later). A reset exactly at the buffer is scheduled.
   */
  public modeFor(resetSeconds: number, now = Date.now()): ContinuationMode {
    const idleStopAt = Math.max(this.limits.limitedSince() ?? now, this.state.lastOwnerActivity);
    return resetSeconds * MS_PER_SECOND < idleStopAt + this.idleMs - this.bufferMs
      ? 'wait'
      : 'scheduled';
  }

  /**
   * A shown owner turn the plan limit refused after `steps` tool steps: its continuation is planned (in-process or a
   * scheduled task) and the chat line says so, with "✖️ Don't continue". Null when it cannot continue by itself (the
   * reset is unknown, or the record could not be written): the turn gets the plain limit line.
   */
  public async onRefusedTurn(steps: number): Promise<ContinuationLine | null> {
    const limit = this.limits.current();
    const reset = effectiveReset(limit);
    if (!limit || !reset) return null;
    // An earlier refusal of this limit already planned it: kept, with its queue
    let record: LimitContinuation | null = queueing(this.known) ? this.known : null;
    if (!record) {
      record = await this.plan(limit, reset, steps);
      if (!record) return null;
    }
    this.known = record;
    const id = record.taskId ?? record.mode;
    return {
      text: `${this.text.refusedLine(limit, { continuing: true })}${this.text.continueLine(steps, record.continueAt)}${record.mode === 'scheduled' ? this.limits.sleepNotice() : ''}`,
      keyboard: prefixCallbacks({
        inline_keyboard: [
          [
            {
              text: this.i18n.t('worker.limitDontContinue'),
              callback_data: callbackData(LIMIT_CONTINUATION.CALLBACK, id),
            },
          ],
        ],
      }),
    };
  }

  /**
   * The record of a new continuation (with its scheduled task for a longer limit), written; null when it failed.
   * `reset`: when the limit is surely over (effectiveReset).
   */
  private async plan(
    limit: ClaudeLimit,
    reset: number,
    steps: number
  ): Promise<LimitContinuation | null> {
    const now = Date.now();
    const mode = this.modeFor(reset, now);
    const continueAt =
      reset +
      (mode === 'wait' ? this.resumeMarginSeconds : LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS);
    const taskId = mode === 'scheduled' ? newTaskId(now, Math.random) : null;
    const record: LimitContinuation = {
      state: 'active',
      mode,
      limitType: limit.type,
      resetsAt: limit.resetsAt ?? reset,
      ...(limit.approximate ? { approximate: true } : {}),
      continueAt,
      taskId,
      steps,
      createdAt: new Date(now).toISOString(),
      queue: [],
    };
    const written = await this.bestEffort.run(
      { reason: 'limit continuation', service: 'S3', operation: 'putObject' },
      async () => {
        if (taskId)
          await this.scheduled.add({
            id: taskId,
            dueAt: isoSeconds(continueAt),
            timeZone: this.zone.get(),
            text: this.i18n.t('worker.limitScheduledTask'),
            createdAt: isoSeconds(Math.floor(now / MS_PER_SECOND)),
          });
        await this.store.save(record);
        return true;
      }
    );
    if (!written) return null;
    this.logger.info(
      `the interrupted task continues ${mode === 'wait' ? 'in-process' : `by the scheduled task ${taskId}`} at ${isoSeconds(continueAt)}`
    );
    if (mode === 'wait') this.arm(continueAt);
    return record;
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

  /** The in-process wait: the continuation at `continueAt` (unix seconds). */
  private arm(continueAt: number): void {
    this.clear();
    const delay = Math.max(0, continueAt * MS_PER_SECOND - Date.now());
    this.timer = setTimeout(() => void this.resumeAtReset(), delay);
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The in-process wait is over: the task continues (unless the owner pressed "✖️ Don't continue" meanwhile). */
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
