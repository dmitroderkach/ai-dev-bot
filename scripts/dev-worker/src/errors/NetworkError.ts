import { AppError } from './AppError.js';

/** An HTTP request failed below HTTP (DNS, connection reset, TLS) after the client's last attempt. */
export class NetworkError extends AppError {
  constructor(
    message: string,
    public readonly attempts: number,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'NetworkError';
  }
}
