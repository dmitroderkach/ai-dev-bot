import { FAILURES } from '../../constants/failures';
import { TELEGRAM } from '../../constants/telegram';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { HttpError } from '../../errors/HttpError';
import { NetworkError } from '../../errors/NetworkError';
import { TelegramRateLimitError } from '../../errors/TelegramRateLimitError';
import { TimeoutError } from '../../errors/TimeoutError';

/** How deep an error's `cause` chain is searched for the Telegram call that failed. */
const CAUSE_DEPTH = 5;

/** The failed Telegram call in an error's cause chain (an action failed because its message did not go out), if any. */
function telegramFailure(error: unknown): ExternalServiceError | null {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH && current; depth++) {
    if (current instanceof ExternalServiceError && current.service === FAILURES.TELEGRAM_SERVICE)
      return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Telegram itself was unavailable: a Telegram call failed for good on a timeout, a network error, a 5xx or its flood
 * control (429). A refusal (another 4xx: Telegram answered, the request was wrong) is not.
 */
export function telegramUnavailable(error: unknown): boolean {
  const failure = telegramFailure(error);
  if (!failure) return false;
  if (failure instanceof TelegramRateLimitError) return true;
  const cause = failure.cause;
  if (cause instanceof TimeoutError || cause instanceof NetworkError) return true;
  return (
    cause instanceof HttpError &&
    (cause.status >= 500 || cause.status === TELEGRAM.TOO_MANY_REQUESTS)
  );
}

/** Telegram refused the request itself (a 4xx other than 429): a retry will not help, a fallback might. */
export function telegramRefused(error: unknown): boolean {
  const cause = telegramFailure(error)?.cause;
  return (
    cause instanceof HttpError &&
    cause.status >= 400 &&
    cause.status < 500 &&
    cause.status !== TELEGRAM.TOO_MANY_REQUESTS
  );
}

/** Telegram refused an edit because the message is gone or can never be edited: a new message must be sent. */
export function messageGone(error: unknown): boolean {
  return (
    telegramRefused(error) && TELEGRAM.MESSAGE_GONE.test(telegramFailure(error)?.message ?? '')
  );
}
