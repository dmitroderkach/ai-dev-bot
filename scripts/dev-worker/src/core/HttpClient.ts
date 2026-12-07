import { inject, injectable } from '../di/decorators';
import { HTTP } from '../constants/http';
import { HttpError } from '../errors/HttpError';
import { NetworkError } from '../errors/NetworkError';
import { TimeoutError } from '../errors/TimeoutError';
import type { HttpRequest, HttpResponse } from '../types/http';
import { Clock } from './Clock';
import type { Logger } from './Logger';
import { LoggerFactory } from './LoggerFactory';

/** The outcome of one attempt: a response, or a failure that may be retried. */
type Attempt =
  | { kind: 'response'; response: HttpResponse }
  | { kind: 'retry'; error: Error; waitMs?: number }
  | { kind: 'fail'; error: Error };

/**
 * fetch with the retry rules of every external call (plan: "Error policy"): a per-attempt timeout, retries with
 * exponential backoff on network errors, timeouts (unless `retryOnTimeout: false`), 5xx and 429 (honouring
 * Retry-After or Telegram's `parameters.retry_after`), no retry of other 4xx, no retry once the caller no longer wants
 * the answer (`stillWanted`). After the last attempt it throws a typed
 * error (HttpError, TimeoutError, NetworkError); it never returns a failure silently. Clients wrap it (one per
 * service).
 */
@injectable()
export class HttpClient {
  private readonly logger: Logger;

  constructor(
    @inject(LoggerFactory) loggerFactory: LoggerFactory,
    @inject(Clock) private readonly clock: Clock
  ) {
    this.logger = loggerFactory.create('HttpClient');
  }

  /** Send the request; resolves with a 2xx (or accepted) response, throws after the last failed attempt. */
  public async request(request: HttpRequest): Promise<HttpResponse> {
    const attempts = Math.max(1, request.attempts ?? HTTP.ATTEMPTS);
    let last: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const outcome = await this.attempt(request, attempt);
      if (outcome.kind === 'response') return outcome.response;
      last = outcome.error;
      if (outcome.kind === 'fail' || attempt === attempts) break;
      if (request.retryOnTimeout === false && outcome.error instanceof TimeoutError) break;
      const waitMs = outcome.waitMs ?? this.backoff(attempt);
      if (waitMs > HTTP.RETRY_AFTER_MAX_MS) break;
      this.logger.warn('retrying', {
        service: request.service,
        operation: request.operation,
        attempt,
        waitMs,
        error: outcome.error,
      });
      await this.clock.sleep(waitMs);
      // Nobody waits for the answer any more (e.g. a redraw whose turn ended): the last failure ends the call
      if (request.stillWanted?.() === false) break;
    }
    throw last;
  }

  private backoff(attempt: number): number {
    return Math.min(HTTP.BACKOFF_BASE_MS * 2 ** (attempt - 1), HTTP.BACKOFF_MAX_MS);
  }

  private async attempt(request: HttpRequest, attempt: number): Promise<Attempt> {
    const timeoutMs = request.timeoutMs ?? HTTP.TIMEOUT_MS;
    const label = `${request.service} ${request.operation}`;
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: request.method ?? 'GET',
        headers: request.headers,
        body: request.body as RequestInit['body'],
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isTimeout(error)) {
        return {
          kind: 'retry',
          error: new TimeoutError(
            `${label}: no answer within ${timeoutMs} ms`,
            timeoutMs,
            attempt,
            error
          ),
        };
      }
      return { kind: 'retry', error: new NetworkError(`${label}: network error`, attempt, error) };
    }
    let body = '';
    let bytes: Uint8Array | undefined;
    try {
      if (request.binary && response.ok) bytes = new Uint8Array(await response.arrayBuffer());
      else body = await response.text();
    } catch (error) {
      if (isTimeout(error)) {
        return {
          kind: 'retry',
          error: new TimeoutError(
            `${label}: body not read within ${timeoutMs} ms`,
            timeoutMs,
            attempt,
            error
          ),
        };
      }
      return { kind: 'retry', error: new NetworkError(`${label}: body not read`, attempt, error) };
    }
    const result: HttpResponse = {
      status: response.status,
      headers: response.headers,
      body,
      bytes,
      json: <T>() => JSON.parse(body) as T,
    };
    if (response.ok || request.acceptStatuses?.includes(response.status)) {
      return { kind: 'response', response: result };
    }
    const error = new HttpError(
      `${label}: HTTP ${response.status}`,
      response.status,
      body.slice(0, HTTP.ERROR_BODY_CHARS),
      attempt
    );
    if (response.status === 429) return { kind: 'retry', error, waitMs: retryAfterMs(result) };
    if (response.status >= 500) return { kind: 'retry', error };
    return { kind: 'fail', error };
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** Retry-After (seconds or a date) or Telegram's `parameters.retry_after`, in ms; undefined: the backoff. */
export function retryAfterMs(response: HttpResponse): number | undefined {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  try {
    const parsed = response.json<{ parameters?: { retry_after?: number } }>();
    const seconds = parsed?.parameters?.retry_after;
    if (typeof seconds === 'number' && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  } catch {
    // Not JSON: the backoff decides
    return undefined;
  }
  return undefined;
}
