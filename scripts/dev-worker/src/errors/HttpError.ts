import { AppError } from './AppError.js';

/** An HTTP answer with a non-2xx status that the client gave up on (or that is not retryable). */
export class HttpError extends AppError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
    public readonly attempts: number,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'HttpError';
  }
}
