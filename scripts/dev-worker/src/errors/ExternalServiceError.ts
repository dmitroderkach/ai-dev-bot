import { AppError } from './AppError.js';

/**
 * A call to an external service (Telegram, S3, SQS, Lambda, Google, GitHub, Claude) failed after the client's last
 * attempt. Carries the service and operation for the failure report.
 */
export class ExternalServiceError extends AppError {
  constructor(
    message: string,
    public readonly service: string,
    public readonly operation: string,
    public readonly attempts: number,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'ExternalServiceError';
  }
}
