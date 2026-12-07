import { TelegramApiError } from './TelegramApiError';

/**
 * Telegram's flood control (429): it asked to wait `retryAfterMs` and the call did not (a redraw, which is skipped, or
 * a wait longer than the call may take).
 */
export class TelegramRateLimitError extends TelegramApiError {
  constructor(
    message: string,
    operation: string,
    attempts: number,
    public readonly retryAfterMs: number,
    cause?: unknown
  ) {
    super(message, operation, attempts, cause);
    this.name = 'TelegramRateLimitError';
  }
}
