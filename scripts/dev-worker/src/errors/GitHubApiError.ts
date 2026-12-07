import { ExternalServiceError } from './ExternalServiceError';
import { HttpError } from './HttpError';

/** A GitHub call failed after the last attempt; `status` is the HTTP status when GitHub answered. */
export class GitHubApiError extends ExternalServiceError {
  constructor(
    message: string,
    operation: string,
    attempts: number,
    cause?: unknown,
    public readonly status?: number
  ) {
    super(message, 'GitHub', operation, attempts, cause);
    this.name = 'GitHubApiError';
  }

  /** From an HttpClient error, with GitHub's own `message` when the body carried one. */
  public static from(operation: string, error: unknown): GitHubApiError {
    if (error instanceof GitHubApiError) return error;
    const attempts = (error as { attempts?: number })?.attempts ?? 1;
    if (error instanceof HttpError) {
      let detail: string;
      try {
        detail = (JSON.parse(error.body) as { message?: string }).message ?? '';
      } catch {
        // Not JSON: the status says it
        detail = '';
      }
      return new GitHubApiError(
        `GitHub ${operation} ${error.status}${detail ? `: ${detail}` : ''}`,
        operation,
        attempts,
        error,
        error.status
      );
    }
    return new GitHubApiError(
      `GitHub ${operation}: ${error instanceof Error ? error.message : String(error)}`,
      operation,
      attempts,
      error
    );
  }
}
