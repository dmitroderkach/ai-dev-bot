import { inject, injectable } from '../di/decorators';
import { StateStore } from '../clients/aws/StateStore';
import { STEPS_PAGE, TURN_STEPS } from '../constants/turnSteps';
import { BestEffort } from '../core/BestEffort';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { OwnerTimeZone } from '../services/chat/OwnerTimeZone';
import type { TurnStepsRecord } from '../types/turnSteps';
import { telegramRefused } from '../utils/telegram/TelegramErrors';
import { parseTurnSteps } from '../utils/turns/StepRecording';
import {
  isTurnId,
  stepsDocument,
  stepsPage,
  turnStepsKey,
  type StepTimes,
} from '../utils/turns/StepsView';

/** What the bucket holds for a turn: its record, nothing (any more), or something this version cannot read. */
type StoredSteps = TurnStepsRecord | 'gone' | 'unreadable';

/**
 * "🔍 Details" under the status of a worker's turn, and the page buttons of what it opens (docs/DEV_WORKER.md, "Step
 * details"): the turn's record from the state bucket as a rich message, one collapsed block per step. The buttons are
 * the fast lane's (`f|steps:…`), so they work while the worker sleeps; in a stack without the fast lane dev-bot gives
 * them to the running worker, which answers with this same class. The record is tool output (untrusted): shown to the
 * owner, never given to a model.
 */
@injectable()
export class StepDetailsCommand {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('StepDetails');
  }

  /**
   * A press: `what` is TURN_STEPS.OPEN (a new message with the newest steps, a reply to the turn's status), or the page
   * to show in the message the button stands under. Best effort: a failure is logged and counted, the owner presses again.
   */
  public async onButton(messageId: number, turnId: string, what: string): Promise<void> {
    const stored = isTurnId(turnId) ? await this.read(turnId) : 'gone';
    await this.bestEffort.run(
      { reason: 'step details', service: 'Telegram', operation: 'sendRichMessage' },
      async () => {
        if (stored === undefined) await this.line(this.i18n.t('steps.readFailed'));
        else if (stored === 'gone') await this.line(this.i18n.t('steps.gone'));
        else if (stored === 'unreadable') await this.line(this.i18n.t('steps.unreadable'));
        else await this.show(messageId, stored, what);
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
    const times = this.times();
    const { blocks, keyboard } = stepsPage(this.i18n, record, times, what);
    try {
      if (what === TURN_STEPS.OPEN)
        await this.chat.sayRich(blocks, { replyTo: messageId, replyMarkup: keyboard });
      else await this.chat.editRich(messageId, blocks, keyboard);
    } catch (error) {
      if (!telegramRefused(error)) throw error;
      // The same steps as a file: the owner gets them whatever Telegram has against the rich message
      this.logger.warn('step details: rich message refused, sending a document', { error });
      const { text, caption } = stepsDocument(this.i18n, record, times);
      await this.chat.sendTextDocument(STEPS_PAGE.DOCUMENT_NAME, text, caption, {
        silent: true,
        replyTo: messageId,
      });
    }
  }

  private async line(text: string): Promise<void> {
    await this.chat.say(text, { silent: true });
  }

  /** The turn's times in the owner's zone: a moment of another day with its date. */
  private times(): StepTimes {
    const timeZone = this.zone.get();
    const day = (ms: number): string => new Date(ms).toLocaleDateString('en-CA', { timeZone });
    const today = day(Date.now());
    return {
      clock: (ms) => this.zone.time(new Date(ms)),
      moment: (ms) => {
        const time = this.zone.time(new Date(ms), { hour: '2-digit', minute: '2-digit' });
        if (day(ms) === today) return time;
        const date = new Date(ms).toLocaleDateString(this.i18n.locale, {
          timeZone,
          day: 'numeric',
          month: 'short',
        });
        return `${date} ${time}`;
      },
    };
  }
}
