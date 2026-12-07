import { inject, injectable } from '../../di/decorators';
import { FailureReporter } from '../../core/FailureReporter';
import { TelegramOutage } from '../../core/TelegramOutage';
import { telegramUnavailable } from '../../utils/telegram/TelegramErrors';

/**
 * A turn's final answer (both lanes) is never lost silently: when Telegram stays unavailable through the client's
 * retries (timeouts, 5xx, flood control longer than a call may wait), the text is kept and sent once Telegram answers
 * again (TelegramOutage, with its one line about the outage), and the failure is counted for that line. A refusal (a
 * 4xx: Telegram answered) still throws: the caller's boundary reports it as before.
 */
@injectable()
export class FinalAnswers {
  constructor(
    @inject(TelegramOutage) private readonly outage: TelegramOutage,
    @inject(FailureReporter) private readonly failures: FailureReporter
  ) {}

  /** Send `text` through `send`; null when Telegram was unavailable and the text is kept for later. */
  public async deliver<T>(text: string, send: () => Promise<T>): Promise<T | null> {
    try {
      return await send();
    } catch (error) {
      if (!telegramUnavailable(error)) throw error;
      this.outage.hold(text);
      await this.failures.critical({
        what: 'failure.answer',
        service: 'Telegram',
        operation: 'sendMessage',
        error,
      });
      return null;
    }
  }
}
