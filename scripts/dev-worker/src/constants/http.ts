/** HTTP defaults of HttpClient (a call may override them). */
export const HTTP = {
  /** Per-attempt timeout. */
  TIMEOUT_MS: 15_000,
  /** Attempts in all (the first one included). */
  ATTEMPTS: 3,
  /** Backoff before attempt n+1: BACKOFF_BASE_MS * 2^(n-1), at most BACKOFF_MAX_MS. */
  BACKOFF_BASE_MS: 500,
  BACKOFF_MAX_MS: 8_000,
  /** A server's Retry-After longer than this is not waited for (the call fails instead). */
  RETRY_AFTER_MAX_MS: 60_000,
  /** How much of an error body goes into HttpError (and the logs). */
  ERROR_BODY_CHARS: 500,
} as const;
