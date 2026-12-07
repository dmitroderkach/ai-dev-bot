import { inject, injectable } from '../../../di/decorators';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { BestEffort } from '../../../core/BestEffort';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import {
  continuationDue,
  isContinuationMessage,
  LimitContinuationStore,
  newContinuation,
  queueing,
  recordLimit,
  recordLimitLasts,
} from '../../../services/limits/LimitContinuationStore';
import type { IncomingMessage } from '../../../types/chat';
import type { ContinuationLine, LimitContinuation } from '../../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../../utils/claude/ClaudeLimits';
import { workerLiveness } from '../../../utils/state/ProgressRecord';
import { FastLaneWorkerLink } from '../commands/FastLaneWorkerLink';
import { HandOverService } from '../tools/HandOverService';
import { FastLaneState } from './FastLaneState';

const MS_PER_SECOND = 1000;

/** The answer to an owner's message the plan limit refused: a line, with "✖️ Don't continue" when it begins one. */
export interface RefusalAnswer {
  text: string;
  keyboard?: ContinuationLine['keyboard'];
}

/**
 * The owner's messages while Claude's plan limit lasts (docs/DEV_WORKER.md, "Claude plan limits"), before they could
 * start a turn of this lane's own Claude (the same subscription: it would only be refused):
 *
 * - the scheduled task that continues what the limit refused (dev-bot sends it as the owner's message after the reset)
 *   goes to the worker as it came, which starts it;
 * - while that continuation waits, the message joins its queue in the state bucket (LimitContinuationStore) and the
 *   owner gets only "📥 Queued: it goes to Claude at hh:mm"; a sleeping worker is not started (the continuation does);
 *   once its limit is over (the reset passed, or the limit was another Claude token's) the message joins it and the
 *   continuation goes to the worker at once;
 * - with no continuation and the limit known (a refusal this lane saw), the message begins one (the first of its queue):
 *   the limit line with "✖️ Don't continue", and a one-off scheduled task after the reset that sends it (a running
 *   worker that takes the task in continues at the reset itself);
 * - with "✖️ Don't continue" pressed for this limit: the limit line, without a turn.
 *
 * A turn of this lane's own Claude the limit refused begins the continuation the same way (onRefusedTurn). Also "✖️
 * Don't continue" under a limit line: the continuation cancelled, its scheduled task and queue gone.
 */
@injectable()
export class LimitGate {
  private readonly logger: Logger;
  /** The record read when the messages arrived, for the first of them. */
  private prefetched: Promise<LimitContinuation | null> | null = null;

  constructor(
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(LimitContinuationStore) private readonly store: LimitContinuationStore,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(FastLaneWorkerLink) private readonly link: FastLaneWorkerLink,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('LimitGate');
  }

  /**
   * Read the continuation record as soon as messages arrive, next to the lane's other start-of-turn writes: the next
   * `handle` takes it (no read of its own in the way of the answer).
   */
  public prefetch(): void {
    this.prefetched = this.read();
  }

  /** The record (unreadable: as if there were none; the lane's own refusal still keeps a turn from the limit). */
  private async read(): Promise<LimitContinuation | null> {
    return (
      (await this.bestEffort.run(
        { reason: 'limit continuation', service: 'S3', operation: 'getObject' },
        () => this.store.read()
      )) ?? null
    );
  }

  /** The owner's message, handled here while the plan limit lasts (true); false: it goes to this lane's Claude. */
  public async handle(message: IncomingMessage): Promise<boolean> {
    const record = await (this.prefetched ?? this.read());
    this.prefetched = null;
    if (isContinuationMessage(record, message)) {
      if (record?.state === 'active') {
        this.logger.info('the scheduled continuation: to the worker');
        await this.handOver.handOverRaw(message, this.i18n.t('fastLane.limitContinuationReason'));
      } else this.logger.info(`the scheduled continuation came when it was ${record?.state}`);
      return true;
    }
    if (record && queueing(record)) {
      const queued = await this.store.enqueue(message);
      if (queued) {
        this.logger.info(`queued for the continuation (${queued.queue.length})`);
        await this.chat.say(this.text.queuedLine(queued.continueAt));
      } else {
        // The queue is full (or "✖️ Don't continue" came meanwhile): the message is not kept
        await this.chat.say(
          this.i18n.t('worker.notDeliveredLimit', {
            limit: this.text.refusedLine(recordLimit(record)),
          })
        );
      }
      return true;
    }
    if (continuationDue(record) && (await this.joinDue(message))) return true;
    const limit = this.limitInForce(record);
    if (!limit) return false;
    const answer =
      record?.state === 'cancelled' && recordLimitLasts(record)
        ? null
        : await this.onRefusedTurn(limit, [message]);
    this.logger.info(
      `the plan limit lasts: ${answer?.keyboard ? 'the continuation begins' : 'the limit line'}, no turn`
    );
    if (answer?.keyboard)
      await this.chat.call('sendMessage', { text: answer.text, reply_markup: answer.keyboard });
    else await this.chat.say(answer?.text ?? this.text.refusedLine(limit));
    return true;
  }

  /**
   * The owner's `messages` the plan limit refused (a turn of this lane's Claude, or a message while the limit is known):
   * they begin the continuation, its queue in their order (no worker task is interrupted), sent to Claude after the
   * reset by a one-off scheduled task; joined to one already active. The answer: the limit line with "✖️ Don't continue"
   * (begun), "📥 Queued" (joined), or null when nothing continues ("✖️ Don't continue" pressed for this limit, the reset
   * unknown, the record not written): the caller's plain limit line.
   */
  public async onRefusedTurn(
    limit: ClaudeLimit | null,
    messages: IncomingMessage[]
  ): Promise<RefusalAnswer | null> {
    const reset = effectiveReset(limit);
    if (!limit || !reset || !messages.length) return null;
    const result = await this.bestEffort.run(
      { reason: 'limit continuation', service: 'S3', operation: 'putObject' },
      () =>
        this.store.begin(
          newContinuation(
            limit,
            reset,
            reset + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS,
            0,
            messages
          )
        )
    );
    if (!result || !('record' in result)) return null;
    const { record } = result;
    if (result.outcome === 'queued') return { text: this.text.queuedLine(record.continueAt) };
    // Whatever the worker does now: the scheduled task sends the queue after the reset (a worker that continues it
    // earlier removes it); written before the line, so the line's button always finds it
    await this.bestEffort.run(
      { reason: 'limit continuation task', service: 'S3', operation: 'putObject' },
      () =>
        this.store.scheduleTask({
          continueAt: record.continueAt,
          text: this.i18n.t(
            record.queueOnly ? 'worker.limitScheduledMessages' : 'worker.limitScheduledTask'
          ),
          timeZone: this.zone.get(),
        })
    );
    return this.text.continuationLine(limit, record.steps, record.resetsAt);
  }

  /**
   * A message while a continuation is due (its limit over: the reset passed before its task came, or the limit was
   * another Claude token's): it joins the queue, and the continuation goes to the worker now, as its scheduled task
   * would (dev-bot starts a sleeping worker). False when none was active any more: the message goes on as any other.
   */
  private async joinDue(message: IncomingMessage): Promise<boolean> {
    const queued = await this.store.enqueue(message);
    if (!queued) return false;
    // None: the worker claimed it meanwhile, with this message in its queue
    const taskId = await this.store.dueTaskId();
    this.logger.info(`the continuation is due: to the worker with ${queued.queue.length} queued`);
    if (taskId)
      await this.handOver.handOverRaw(
        {
          text: this.i18n.t(
            queued.queueOnly ? 'worker.limitScheduledMessages' : 'worker.limitScheduledTask'
          ),
          // The id dev-bot gives the scheduled task's message (a string, as dev-bot passes it on)
          message_id:
            `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${taskId}` as unknown as number,
        },
        this.i18n.t('fastLane.limitContinuationReason')
      );
    await this.chat.say(this.text.queuedLine(Math.floor(Date.now() / MS_PER_SECOND)));
    return true;
  }

  /**
   * "✖️ Don't continue" (`resetsAt`: the button's limit), in any state of the worker (running, stopping, asleep): the
   * continuation cancelled and its queued messages dropped, its scheduled task removed (a lane that writes it meanwhile
   * removes it itself once it sees the cancel), the button removed. A continuation that has started is not stopped (the
   * line says so); a second press (or Telegram's retry of this one) only removes the button: one answer.
   */
  public async onCancelButton(messageId: number, resetsAt?: string): Promise<void> {
    const reset = Number(resetsAt);
    const result = await this.store.cancel(resetsAt && Number.isFinite(reset) ? reset : undefined);
    if (result.outcome === 'cancelled' && result.record.taskId) {
      const { taskId } = result.record;
      // Best effort: the record says cancelled, so the task, should it still come, is dropped by both lanes
      await this.bestEffort.run(
        { reason: 'limit continuation task removed', service: 'S3', operation: 'deleteObject' },
        () => this.store.removeTask(taskId)
      );
    }
    await this.chat.editButtons(messageId);
    if (result.outcome === 'already-cancelled') return;
    if (result.outcome === 'cancelled') {
      await this.chat.say(
        this.text.cancelledLine(result.record.queue.length, result.record.queueOnly)
      );
      return;
    }
    // Continued: the worker in a turn now is in the continuation's (or one after it); it is not stopped from here
    const running =
      result.outcome === 'continued' && workerLiveness(await this.link.progress()) === 'busy';
    await this.chat.say(
      this.i18n.t(running ? 'worker.limitCancelStarted' : 'worker.limitCancelStale')
    );
  }

  /** The plan limit known to last now: the continuation record's (cancelled or not), else this lane's own refusal. */
  private limitInForce(record: LimitContinuation | null): ClaudeLimit | null {
    const now = Date.now();
    if (record && record.state !== 'done' && recordLimitLasts(record, now))
      return recordLimit(record);
    const own = this.state.claudeLimit;
    const reset = effectiveReset(own);
    if (own && reset && reset * MS_PER_SECOND > now) return own;
    return null;
  }
}
