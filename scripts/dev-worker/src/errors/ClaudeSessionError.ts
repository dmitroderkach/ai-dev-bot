import { ExternalServiceError } from './ExternalServiceError.js';

/** A Claude call failed after the last attempt. */
export class ClaudeSessionError extends ExternalServiceError {
  constructor(message: string, operation: string, attempts: number, cause?: unknown) {
    super(message, 'Claude', operation, attempts, cause);
    this.name = 'ClaudeSessionError';
  }
}
