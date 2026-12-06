import { randomUUID } from 'node:crypto';
import { inject, injectable } from '../../di/decorators';
import { LambdaInvoker } from '../../clients/LambdaInvoker';
import { StateStore } from '../../clients/StateStore';
import { FAST_LANE } from '../../constants/fastLane';
import { STATE_KEYS } from '../../constants/state';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { FailureReporter } from '../../core/FailureReporter';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/Chat';
import { ChatLog } from '../../services/ChatLog';
import { PinnedStatus } from '../../services/PinnedStatus';
import { TypingKeeper } from '../../services/TypingKeeper';
import type { IncomingMessage } from '../../types/chat';
import type { ProgressRecord } from '../../types/progress';
import { handOverAttachments, handOverMessage, taskText } from '../../utils/FastLaneCore';
import { workerLiveness } from '../../utils/SessionState';
import { FastLaneState } from './FastLaneState';

/** What the tools get back when a hand-over did not reach dev-bot (they tell the owner). */
export const HANDOVER_FAILED =
  'Handing over failed: tell the owner the working worker could not be reached and to send /up.';
export const HANDED_OVER =
  'Handed over: dev-bot puts the task into the worker queue and starts the worker (or it is already running).';
const REASON_MAX = 200;

/** dev-bot's hand_over request in the state bucket. */
interface HandOverRequest {
  reason?: string;
  since: number;
  message: IncomingMessage;
  control?: Record<string, unknown>;
  interrupt?: boolean;
  start?: boolean;
}

/**
 * Hand-overs to the worker through dev-bot ({ action: hand_over }): the project's permissions boundary lets no role but
 * the gate's dev-bot write the worker's queue (a message there is the owner's word), so the task goes into an S3
 * object only this role and the worker task's can write, and the invocation names only its key (anyone can invoke
 * dev-bot directly, so dev-bot trusts the object, not the event). Also the stop of the worker's turn and the fail
 * closed path (the owner's message as it came, when the fast lane cannot answer it safely).
 *
 * Env: DEV_BOT_FUNCTION.
 */
@injectable()
export class HandOverService {
  private readonly logger: Logger;
  private readonly devBot: string;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(LambdaInvoker) private readonly lambda: LambdaInvoker,
    @inject(ChatLog) private readonly chatLog: ChatLog,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(Chat) private readonly chat: Chat,
    @inject(TypingKeeper) private readonly typing: TypingKeeper,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('HandOverService');
    this.devBot = config.string('DEV_BOT_FUNCTION', '');
  }

  /**
   * A task for the worker (dated now: the worker skips older messages): the owner's voice message of this turn makes
   * the worker answer by voice too; the owner's screenshots / files of this turn always go along.
   */
  public async handOver(task: string, context?: string): Promise<string> {
    const { body, date } = handOverMessage({
      task,
      context,
      spoken: this.state.voiceTrigger === 'voice',
      attachments: handOverAttachments(this.state.turnMessages),
    });
    // The whole task for dev-bot's line in the chat (it shows it in full, folded when long)
    return this.toWorker(body, date, taskText(task));
  }

  /**
   * The owner's message as it came (attachments too), passed on to the worker unchanged but dated now and marked as a
   * hand-over: voice messages the fast lane could not transcribe and messages the fast lane cannot take.
   */
  public async handOverRaw(message: IncomingMessage, reason: string): Promise<string> {
    const date = Math.floor(Date.now() / 1000);
    const body: IncomingMessage = { ...message, date, handover: true };
    delete body.callback;
    return this.toWorker(body, date, reason);
  }

  /**
   * The subagent the owner is viewing in the chat (the worker's progress record, only while the worker runs), or null:
   * then every owner message is for it, handed over as it came (the worker relays it), never answered here.
   */
  public async viewedSubagent(): Promise<{ id: string; description?: string } | null> {
    const progress = await this.bestEffort.run(
      { reason: 'progress record read', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<ProgressRecord>(STATE_KEYS.PROGRESS)
    );
    if (!progress?.viewing?.id) return null;
    return ['running', 'busy'].includes(workerLiveness(progress)) ? progress.viewing : null;
  }

  /**
   * The owner wants the worker's running turn stopped: "/stop" with `interrupt` to its queue through dev-bot. Never
   * sent to a worker that is not running (dev-bot would start one for it).
   */
  public async stopWorker(reason: string): Promise<string> {
    const progress = await this.bestEffort.run(
      { reason: 'progress record read', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<ProgressRecord>(STATE_KEYS.PROGRESS)
    );
    // A stale record (a crashed worker) runs nothing: a stop must never start a worker
    if (workerLiveness(progress ?? null) !== 'busy')
      return 'The worker is not running a turn (progress record): nothing to stop. Tell the owner so.';
    const result = await this.handOverRaw(
      {
        text: '/stop',
        interrupt: true,
        start: false,
        reason: String(reason ?? '').slice(0, REASON_MAX),
      },
      this.i18n.t('fastLane.stopReason')
    );
    return /failed/.test(result) ? result : 'Stop sent: the worker interrupts its turn now.';
  }

  /** Fail closed: the fast lane cannot answer safely, so the owner's message goes to the worker as it is. */
  public async failClosed(message: IncomingMessage | null, reason: string): Promise<void> {
    this.logger.warn(`fail closed: ${reason}`);
    if (!this.state.turnActive) this.typing.stop();
    await this.bestEffort.run(
      { reason: 'fail-closed notice', service: 'Telegram', operation: 'sendMessage' },
      () => this.chat.say(this.i18n.t('fastLane.unavailable'))
    );
    if (message && !message.callback) {
      await this.handOverRaw(
        message,
        taskText(message.text || this.i18n.t('fastLane.attachmentMessage'))
      );
    }
  }

  /** Through dev-bot: the request object, then the asynchronous invoke naming its key. */
  public async toWorker(body: IncomingMessage, date: number, reason: string): Promise<string> {
    const key = `${FAST_LANE.HANDOVER_PREFIX}${randomUUID()}.json`;
    try {
      // dev-bot reads `control`, `interrupt` and `start` (false: only for a running worker) from the top level
      const request: HandOverRequest = { reason, since: date, message: body };
      if (body.control) request.control = body.control;
      if (body.interrupt === true) request.interrupt = true;
      if (body.start === false) request.start = false;
      await this.store.put(key, JSON.stringify(request), { ifNoneMatch: '*' });
      await this.lambda.invokeAsync(this.devBot, { action: 'hand_over', key });
    } catch (error) {
      // Critical: the owner's task did not reach the worker (the model also tells the owner)
      await this.failures.critical({
        what: 'failure.handOver',
        service: 'dev-bot',
        operation: 'hand_over',
        error,
      });
      return HANDOVER_FAILED;
    }
    if (!body.control) {
      // In the chat log at the moment it is made: the worker and the next turns see what went where
      await this.chatLog.append('fast-lane', `Handed over to the worker: ${reason ?? 'a task'}`);
    }
    if (!body.control && body.interrupt !== true && body.start !== false) {
      // A task: a sleeping worker is being started now, which the pinned status shows at once
      this.state.lastHandoverAt = new Date().toISOString();
      void this.pinned.update();
    }
    return HANDED_OVER;
  }
}
