import { ExternalServiceError } from './ExternalServiceError.js';

/** A GitHub call failed after the last attempt. */
export class GitHubApiError extends ExternalServiceError {
  constructor(message: string, operation: string, attempts: number, cause?: unknown) {
    super(message, 'GitHub', operation, attempts, cause);
    this.name = 'GitHubApiError';
  }
}
