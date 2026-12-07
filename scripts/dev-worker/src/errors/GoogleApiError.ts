import { ExternalServiceError } from './ExternalServiceError';
import { HttpError } from './HttpError';

/** A Google call failed after the last attempt; `status` is the HTTP status when Google answered. */
export class GoogleApiError extends ExternalServiceError {
  constructor(
    message: string,
    operation: string,
    attempts: number,
    cause?: unknown,
    public readonly status?: number
  ) {
    super(message, 'Google', operation, attempts, cause);
    this.name = 'GoogleApiError';
  }

  /** From an HttpClient error, with Google's own message (`error.message` of the JSON body) when there is one. */
  public static from(operation: string, error: unknown): GoogleApiError {
    if (error instanceof GoogleApiError) return error;
    const attempts = (error as { attempts?: number })?.attempts ?? 1;
    if (error instanceof HttpError) {
      let detail: string;
      try {
        detail = (JSON.parse(error.body) as { error?: { message?: string } }).error?.message ?? '';
      } catch {
        // Not JSON: the status says it
        detail = '';
      }
      return new GoogleApiError(
        `Google ${operation} ${error.status}${detail ? `: ${detail}` : ''}`,
        operation,
        attempts,
        error,
        error.status
      );
    }
    return new GoogleApiError(
      `Google ${operation}: ${error instanceof Error ? error.message : String(error)}`,
      operation,
      attempts,
      error
    );
  }
}
