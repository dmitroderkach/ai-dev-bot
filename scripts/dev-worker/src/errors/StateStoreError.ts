import { ExternalServiceError } from './ExternalServiceError.js';

/** A S3 call failed after the last attempt. */
export class StateStoreError extends ExternalServiceError {
  constructor(message: string, operation: string, attempts: number, cause?: unknown) {
    super(message, 'S3', operation, attempts, cause);
    this.name = 'StateStoreError';
  }
}
