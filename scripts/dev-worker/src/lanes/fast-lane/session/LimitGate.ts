import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import {
  isContinuationMessage,
  LimitContinuationStore,
  queueing,
  recordLimit,
  recordLimitLasts,
} from '../../../services/limits/LimitContinuationStore';
import type { IncomingMessage } from '../../../types/chat';
import type { LimitContinuation } from '../../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../../utils/claude/ClaudeLimits';
import { workerLiveness } from '../../../utils/state/ProgressRecord';
import { FastLaneWorkerLink } from '../commands/FastLaneWorkerLink';
import { HandOverService } from '../tools/HandOverService';
import { FastLaneState } from './FastLaneState';

const MS_PER_SECOND = 1000;

/**
 * The owner's messages while Claude's plan limit lasts (docs/DEV_WORKER.md, "Claude plan limits"), before they could
 * start a turn of this lane's own Claude (the same subscription: it would only be refused):
 *
 * - the scheduled task that continues the owner's task the limit interrupted (dev-bot sends it as the owner's message
 *   after the reset) goes to the worker as it came, which starts it;
 * - while that continuation waits, the message joins its queue in the state bucket (LimitContinuationStore) and the
 *   owner gets only "📥 Queued: it goes to Claude at hh:mm"; a sleeping worker is not started (the continuation does);
 * - with no continuation (none planned, or "✖️ Don't continue" pressed) and the limit known (that record, or a refusal
 *   this lane saw), the limit line, without a turn.
 *
 * Also "✖️ Don't continue" under the worker's limit line: the continuation cancelled, its scheduled task and queue gone.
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
    const limit = this.limitInForce(record);
    if (!limit) return false;
    this.logger.info('the plan limit lasts: the limit line, no turn');
    await this.chat.say(this.text.refusedLine(limit));
    return true;
  }

  /**
   * "✖️ Don't continue" (`resetsAt`: the button's limit), in any state of the worker (running, stopping, asleep): the
   * continuation cancelled and its queued messages dropped, its scheduled task removed (a worker that writes it while
   * stopping removes it itself once it sees the cancel), the button removed. A continuation that has started is not
   * stopped (the line says so); a second press (or Telegram's retry of this one) only removes the button: one answer.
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
      await this.chat.say(this.text.cancelledLine(result.record.queue.length));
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
