import { ExternalServiceError } from './ExternalServiceError.js';

/** A Telegram call failed after the last attempt. */
export class TelegramApiError extends ExternalServiceError {
  constructor(message: string, operation: string, attempts: number, cause?: unknown) {
    super(message, 'Telegram', operation, attempts, cause);
    this.name = 'TelegramApiError';
  }
}
