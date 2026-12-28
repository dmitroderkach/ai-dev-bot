import { inject, injectable } from '../../di/decorators';
import { STEPS_PAGE } from '../../constants/turnSteps';
import { BestEffort } from '../../core/BestEffort';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { Translator } from '../../i18n/Translator';
import type { EditOptions } from '../../types/telegram';
import type { TurnStepsRecord } from '../../types/turnSteps';
import { prefixCallbacks } from '../../utils/fast-lane/FastLaneCallbacks';
import { messageGone, telegramRefused } from '../../utils/telegram/TelegramErrors';
import {
  detailsKeyboard,
  stepsDocument,
  stepsPage,
  type StepsPage,
} from '../../utils/turns/StepsView';
import { Chat } from './Chat';
import { OwnerTimeZone } from './OwnerTimeZone';

/**
 * What became of an edit that shows the details: `skipped`: a redraw Telegram's flood control or a newer one stopped;
 * `refused`: Telegram does not take them (a 4xx); `gone`: the message is not there any more.
 */
export type DetailsOutcome = 'shown' | 'skipped' | 'refused' | 'gone';

/**
 * The step details inside the status message of a turn (docs/DEV_WORKER.md, "Step details"): opened and closed in place.
 * The worker draws a running turn's (TurnStatusMessage), either lane an ended turn's from its record; the buttons of the
 * latter are always the fast lane's (`f|steps:…`), so they work while the worker sleeps.
 */
@injectable()
export class StepDetailsMessage {
  private readonly logger: Logger;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('StepDetailsMessage');
  }

  /** Page `asked` of a turn's steps under its status line, with buttons for the lane that draws it. */
  public page(record: TurnStepsRecord, statusLine: string, asked: string): StepsPage {
    return stepsPage(this.i18n, record, this.moment, statusLine, asked);
  }

  /** Edit the details in. A refusal is logged and told to the caller; any other failure throws. */
  public async show(
    messageId: number,
    { blocks, keyboard }: StepsPage,
    options: EditOptions = {}
  ): Promise<DetailsOutcome> {
    try {
      return (await this.chat.editRich(messageId, blocks, keyboard, options)) ? 'shown' : 'skipped';
    } catch (error) {
      if (!telegramRefused(error)) throw error;
      const gone = messageGone(error);
      this.logger.warn(`step details: ${gone ? 'the message is gone' : 'rich message refused'}`, {
        error,
      });
      return gone ? 'gone' : 'refused';
    }
  }

  /** The details of an ended turn. */
  public async openEnded(
    messageId: number,
    record: TurnStepsRecord,
    asked: string
  ): Promise<DetailsOutcome> {
    const { blocks, keyboard } = this.page(record, this.statusLine(record), asked);
    return this.show(messageId, { blocks, keyboard: prefixCallbacks(keyboard) });
  }

  /** The plain status line of an ended turn with "🔍 Details". */
  public async closeEnded(messageId: number, record: TurnStepsRecord): Promise<void> {
    await this.chat.edit(messageId, this.statusLine(record), {
      replyMarkup: prefixCallbacks(detailsKeyboard(this.i18n, record.turnId)),
    });
  }

  /** The whole turn as a silent text file, for a rich message Telegram refused. Best effort. */
  public async sendDocument(messageId: number, record: TurnStepsRecord): Promise<void> {
    await this.bestEffort.run(
      { reason: 'step details document', service: 'Telegram', operation: 'sendDocument' },
      () => {
        const { text, caption } = stepsDocument(this.i18n, record, this.moment);
        return this.chat.sendTextDocument(STEPS_PAGE.DOCUMENT_NAME, text, caption, {
          silent: true,
          replyTo: messageId,
        });
      }
    );
  }

  /** The final status; a record without it (its last write never came through): when the turn was and its steps. */
  private statusLine(record: TurnStepsRecord): string {
    return record.statusLine ?? stepsDocument(this.i18n, record, this.moment).caption;
  }

  /** A moment in the owner's zone: the time, on another day with its date. */
  private readonly moment = (ms: number): string => {
    const timeZone = this.zone.get();
    const day = (at: number): string => new Date(at).toLocaleDateString('en-CA', { timeZone });
    const time = this.zone.time(new Date(ms), { hour: '2-digit', minute: '2-digit' });
    if (day(ms) === day(Date.now())) return time;
    const date = new Date(ms).toLocaleDateString(this.i18n.locale, {
      timeZone,
      day: 'numeric',
      month: 'short',
    });
    return `${date} ${time}`;
  };
}
