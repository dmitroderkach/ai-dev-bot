import { AppError } from './AppError.js';

/** An HTTP request (or another bounded call) did not finish within its per-attempt timeout. */
export class TimeoutError extends AppError {
  constructor(
    message: string,
    public readonly timeoutMs: number,
    public readonly attempts: number,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'TimeoutError';
  }
}
