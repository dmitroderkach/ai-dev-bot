import { inject, injectable } from '../../di/decorators';
import { BestEffort } from '../../core/BestEffort';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../chat/Chat';
import { ClaudeLimitText } from '../chat/ClaudeLimitText';
import { LimitContinuationStore } from './LimitContinuationStore';

/**
 * "✖️ Don't continue" under a limit line, the same whichever lane sent the line and whichever receives the press: its
 * data is the fast lane's (`f|lc:<the limit's reset>`), so dev-bot gives it to the fast lane, which works while the
 * worker runs, stops or sleeps; a stack without the fast lane gives it to the running worker. Both cancel through the
 * shared record (LimitContinuationStore.cancel), never with the stale-question answer of the other buttons. `/scheduled`'s
 * cancel of the continuation's task cancels it the same way.
 */
@injectable()
export class LimitCancelButton {
  constructor(
    @inject(LimitContinuationStore) private readonly store: LimitContinuationStore,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /**
   * The press (`resetsAt`: the button's limit): the continuation cancelled and its queued messages dropped, its
   * scheduled task removed (a lane that writes it meanwhile removes it itself once it sees the cancel), the button
   * removed. A continuation that has started is not stopped (the line says so: `workerBusy`, the worker in a turn now,
   * tells "too late" from "already done"); a second press (or Telegram's retry of this one) only removes the button: one
   * answer.
   */
  public async press(
    messageId: number,
    resetsAt: string | undefined,
    workerBusy: () => Promise<boolean>
  ): Promise<void> {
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
    const running = result.outcome === 'continued' && (await workerBusy());
    await this.chat.say(
      this.i18n.t(running ? 'worker.limitCancelStarted' : 'worker.limitCancelStale')
    );
  }

  /**
   * `/scheduled`'s cancel of the one-off task `taskId` (either lane's list): when it is the scheduled task of the active
   * continuation, the continuation is cancelled as by "✖️ Don't continue" (its queue dropped, said), not only its task
   * removed (the record would still continue it with the next message or the worker's start). True then; the caller
   * removes the task and shows the list again, as for any task.
   */
  public async cancelFromScheduled(taskId: string): Promise<boolean> {
    const record = await this.store.read();
    if (record?.state !== 'active' || record.taskId !== taskId) return false;
    // The record's own limit: one begun meanwhile (another limit) is not this task's to cancel
    const result = await this.store.cancel(record.resetsAt);
    if (result.outcome !== 'cancelled') return false;
    await this.chat.say(
      this.text.cancelledLine(result.record.queue.length, result.record.queueOnly)
    );
    return true;
  }
}
