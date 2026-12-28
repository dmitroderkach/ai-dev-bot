import { inject, injectable } from '../di/decorators';
import { StateStore } from '../clients/aws/StateStore';
import { TURN_STEPS } from '../constants/turnSteps';
import { BestEffort } from '../core/BestEffort';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { StepDetailsMessage } from '../services/chat/StepDetailsMessage';
import type { TurnStepsRecord } from '../types/turnSteps';
import { parseTurnSteps } from '../utils/turns/StepRecording';
import { isTurnId, turnStepsKey } from '../utils/turns/StepsView';

/** What the bucket holds for a turn: its record, nothing (any more), or something this version cannot read. */
type StoredSteps = TurnStepsRecord | 'gone' | 'unreadable';

/**
 * The buttons of an ended turn's status (docs/DEV_WORKER.md, "Step details"): "🔍 Details", the pages and "✖️ Hide",
 * answered in that message from the turn's record in the state bucket. The buttons are the fast lane's (`f|steps:…`), so
 * they work while the worker sleeps; the worker answers with this same class in a stack without the fast lane, and a
 * press of a running turn's button that arrives once that turn is over. The record is tool output (untrusted): shown to
 * the owner, never given to a model.
 */
@injectable()
export class StepDetailsCommand {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(StepDetailsMessage) private readonly details: StepDetailsMessage,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('StepDetails');
  }

  /**
   * A press: `what` is TURN_STEPS.OPEN (the newest steps), TURN_STEPS.HIDE or a page's index. Best effort: a failure is
   * logged and counted, the owner presses again.
   */
  public async onButton(messageId: number, turnId: string, what: string): Promise<void> {
    const stored = isTurnId(turnId) ? await this.read(turnId) : 'gone';
    await this.bestEffort.run(
      { reason: 'step details', service: 'Telegram', operation: 'editMessageText' },
      async () => {
        if (stored === undefined) await this.line(this.i18n.t('steps.readFailed'));
        else if (typeof stored === 'object') await this.show(messageId, stored, what);
        else {
          const text = this.i18n.t(stored === 'gone' ? 'steps.gone' : 'steps.unreadable');
          // The status line went with the record: hidden all the same, this line in its place
          if (what === TURN_STEPS.HIDE) await this.chat.edit(messageId, text);
          else await this.line(text);
        }
      }
    );
  }

  /** The turn's record; undefined when the bucket could not be read. */
  private async read(turnId: string): Promise<StoredSteps | undefined> {
    return this.bestEffort.run(
      { reason: 'step details read', service: 'S3', operation: 'getObject' },
      async () => {
        // The fast lane may not list inbox/: S3 answers a missing object there with 403
        const object = await this.store.getObject(turnStepsKey(turnId), {
          accessDeniedIsMissing: true,
        });
        if (!object) return 'gone';
        const record = this.parse(object.text);
        // The buttons lead to the object just read, whatever the record says
        return record ? { ...record, turnId } : 'unreadable';
      }
    );
  }

  private parse(text: string): TurnStepsRecord | null {
    try {
      return parseTurnSteps(JSON.parse(text));
    } catch (error) {
      this.logger.warn('step details: the record is no JSON', { error });
      return null;
    }
  }

  private async show(messageId: number, record: TurnStepsRecord, what: string): Promise<void> {
    if (what === TURN_STEPS.HIDE) return this.details.closeEnded(messageId, record);
    if ((await this.details.openEnded(messageId, record, what)) !== 'refused') return;
    // The same steps as a file: the owner gets them whatever Telegram has against the rich message
    await this.details.sendDocument(messageId, record);
    await this.details.closeEnded(messageId, record);
  }

  private async line(text: string): Promise<void> {
    await this.chat.say(text, { silent: true });
  }
}
