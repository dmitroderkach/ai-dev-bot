import { ExternalServiceError } from './ExternalServiceError';

/** A Google call failed after the last attempt. */
export class GoogleApiError extends ExternalServiceError {
  constructor(message: string, operation: string, attempts: number, cause?: unknown) {
    super(message, 'Google', operation, attempts, cause);
    this.name = 'GoogleApiError';
  }
}
