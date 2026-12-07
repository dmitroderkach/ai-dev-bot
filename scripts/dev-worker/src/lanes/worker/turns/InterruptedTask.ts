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
  continuationLane,
  isContinuationMessage,
  isoSeconds,
  LimitContinuationStore,
  newContinuation,
  queueing,
  recordLimit,
} from '../../../services/limits/LimitContinuationStore';
import type { IncomingMessage } from '../../../types/chat';
import type { ContinuationLine, LimitContinuation } from '../../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../../utils/claude/ClaudeLimits';
import { RateLimits } from './RateLimits';
import { WorkerState } from '../session/WorkerState';

const MS_PER_SECOND = 1000;

export type { ContinuationLine } from '../../../types/limits';

/**
 * The owner's task or messages Claude's plan limit refused, sent to Claude by itself after the reset (docs/DEV_WORKER.md,
 * "Claude plan limits"). When a limit refuses a shown owner turn, or an owner's message while it lasts (the message is
 * then the first of the queue, no task was interrupted), the continuation is active: while the worker runs it continues
 * RESUME_MARGIN after the reset; a worker that stops before that (the idle stop, /down, any orderly stop) leaves a
 * one-off scheduled task for SCHEDULE_MARGIN after the reset (visible in /scheduled; it starts the sleeping worker). The
 * record both lanes share (services/limits/LimitContinuationStore) keeps the owner's messages sent meanwhile; they go to
 * Claude with the continuation, after its note, in one turn. "✖️ Don't continue" (a fast lane button) cancels it. A
 * continuation the fast lane began (the owner's messages its own Claude refused) is the fast lane's: this run only knows
 * its limit and queues into it, unless its own work joins it (the record then the worker's).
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
  /**
   * Sends the continuation to Claude (MessageDelivery.continueAfterLimit), set once by the lane: the queued messages,
   * whether a task was interrupted (false: only the messages go), and what started a refused turn that was not the
   * owner's (`prompt`: the background task notifications).
   */
  public onResume: (
    queue: IncomingMessage[],
    interrupted: boolean,
    prompt?: string
  ) => Promise<void> = async () => {
    this.logger.warn('no continuation delivery set');
  };

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(LimitContinuationStore) private readonly store: LimitContinuationStore,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Chat) private readonly chat: Chat,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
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
   * At start: the continuation an earlier run (or the fast lane) left active is this run's to continue. Its limit still
   * lasts: this run knows it (the owner's messages are queued, not refused by Claude) and continues after the reset. The
   * limit is over: its scheduled task (the message that may have started this run) continues it, or, with none, this
   * run at once; so does a limit of another Claude token (the owner replaced it: nothing to wait for).
   */
  public async load(): Promise<void> {
    const record = await this.store.read();
    this.known = record?.state === 'active' ? record : null;
    if (!this.known) return;
    const lasts = queueing(this.known);
    if (lasts) this.limits.restore(recordLimit(this.known));
    // The fast lane's (the owner's messages its Claude refused): it answers them itself after the reset; this run only
    // knows the limit (the owner's messages here join that queue)
    if (continuationLane(this.known) === 'fast-lane') return;
    if (this.store.otherToken(this.known)) {
      this.logger.info("the continuation's limit was another Claude token's: it continues now");
      this.arm(0);
    } else if (lasts || !this.known.taskId) this.arm(this.resumeAt(this.known));
  }

  /**
   * A shown turn the plan limit refused after `steps` tool steps, the owner's or Claude's own for a background task's
   * result (`prompt`: its task notifications, sent again with the continuation): its continuation is active (this run
   * continues it after the reset) and the chat line says so, with "✖️ Don't continue" when it begins the limit episode;
   * one already active (begun by either lane) takes the task in and the line is only "📥 Queued": one button per
   * episode. Null when it cannot continue by itself (the reset is unknown, "✖️ Don't continue" was pressed for this
   * limit, or the record could not be written): the turn gets the plain limit line.
   */
  public async onRefusedTurn(
    steps: number,
    { background = false, prompt }: { background?: boolean; prompt?: string } = {}
  ): Promise<ContinuationLine | null> {
    const begun = await this.begin(steps, [], prompt);
    if (!begun) return null;
    if (begun.outcome !== 'started') return { text: this.text.queuedLine(begun.record.continueAt) };
    return this.text.continuationLine(
      begun.limit,
      steps,
      begun.record.resetsAt,
      this.limits.sleepNotice({ continuing: true }),
      background
    );
  }

  /**
   * The owner's message while the limit lasts (the lane knows it: no turn is started to be refused): kept for the
   * continuation (true). With none active it begins one, the message first in its queue, and the owner gets the limit
   * line with "✖️ Don't continue" once; later messages only "📥 Queued". False when nothing continues ("✖️ Don't
   * continue" pressed, the queue full, the record not written): the limit line then.
   */
  public async queue(message: IncomingMessage): Promise<boolean> {
    const queued = this.known ? await this.store.enqueue(message) : null;
    if (queued) {
      this.known = queued;
      await this.chat.say(this.text.queuedLine(queued.continueAt));
      return true;
    }
    const begun = await this.begin(0, [message]);
    if (!begun) {
      this.known = null;
      return false;
    }
    if (begun.outcome === 'queued') {
      await this.chat.say(this.text.queuedLine(begun.record.continueAt));
      return true;
    }
    const line = this.text.continuationLine(
      begun.limit,
      0,
      begun.record.resetsAt,
      this.limits.sleepNotice({ continuing: true })
    );
    await this.chat.call('sendMessage', { text: line.text, reply_markup: line.keyboard });
    return true;
  }

  /**
   * The continuation of the limit in force, begun (or joined): the worker's refused task after `steps` steps, or the
   * owner's refused `messages` (then no task was interrupted). Armed to continue after the reset; null when it cannot.
   */
  private async begin(
    steps: number,
    messages: IncomingMessage[],
    prompt?: string
  ): Promise<{
    outcome: 'started' | 'joined' | 'queued';
    record: LimitContinuation;
    limit: ClaudeLimit;
  } | null> {
    const limit = this.limits.current();
    const reset = effectiveReset(limit);
    if (!limit || !reset) return null;
    const result = await this.bestEffort.run(
      { reason: 'limit continuation', service: 'S3', operation: 'putObject' },
      () =>
        this.store.begin(
          newContinuation(limit, reset, reset + this.resumeMarginSeconds, steps, messages, {
            lane: 'worker',
            prompt,
          })
        )
    );
    if (!result || !('record' in result)) return null;
    this.known = result.record;
    // Begun or the worker's task joined (the record the worker's then): this run continues it at the reset (its claim
    // removes any scheduled task); a message queued in the fast lane's continuation is the fast lane's to answer
    if (result.outcome !== 'queued') {
      this.logger.info(
        `the ${messages.length ? 'refused message goes' : 'interrupted task continues'} at ${isoSeconds(this.resumeAt(result.record))}`
      );
      this.arm(this.resumeAt(result.record));
    }
    return { outcome: result.outcome, record: result.record, limit };
  }

  /**
   * The worker stops (the idle stop, /down, any orderly stop) while the continuation is active: a one-off scheduled task
   * continues it SCHEDULE_MARGIN after the reset (after now, when the reset has passed). The margin keeps it from
   * arriving before the stop is over: dev-bot then hands it to the next start as any message sent while the worker
   * stops. Race-safe against "✖️ Don't continue" (LimitContinuationStore.scheduleTask).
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
    const from = Math.max(
      effectiveReset(recordLimit(record)) ?? record.resetsAt,
      Math.floor(Date.now() / MS_PER_SECOND)
    );
    await this.store.scheduleTask({
      continueAt: from + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS,
      text: this.i18n.t(
        record.queueOnly ? 'worker.limitScheduledMessages' : 'worker.limitScheduledTask'
      ),
      timeZone: this.zone.get(),
    });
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
    // The fast lane's continuation is not this run's to take (the fast lane answers it after the reset)
    if (record && continuationDue(record) && continuationLane(record) === 'worker')
      await this.resume();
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
    const interrupted = !record.queueOnly;
    this.logger.info(
      `the ${interrupted ? 'interrupted task continues' : 'refused messages go'} with ${count} queued message(s)`
    );
    if (!interrupted && !count) return;
    await this.chat.say(
      !interrupted
        ? this.i18n.plural('worker.limitResumedMessages', count)
        : count
          ? this.i18n.plural('worker.limitResumedQueued', count)
          : this.i18n.t('worker.limitResumed')
    );
    await this.onResume(record.queue, interrupted, record.prompt);
  }
}
