/** AWS clients (StateStore, QueueClient, LambdaInvoker, SecretsProvider, TranscribeClient, CloudWatchLogsClient). */
export const AWS = {
  /** The region of a command-line entry when AWS_REGION is not set (the workflows and CodeBuild set it). */
  DEFAULT_REGION: 'eu-central-1',
  /** Attempts of the SDK's standard retry mode (network errors, 5xx, throttling), the first one included. */
  MAX_ATTEMPTS: 3,
  /** A conditional read-modify-write is retried this often on an ETag conflict (another writer won). */
  UPDATE_ATTEMPTS: 4,
  /** Secrets are read once per process for this long. */
  SECRET_CACHE_MS: 5 * 60_000,
  /** AWS Transcribe: poll interval and the longest wait for a job. */
  TRANSCRIBE_POLL_MS: 2000,
  TRANSCRIBE_TIMEOUT_MS: 180_000,
  /** Language identification (`IdentifyLanguage`) takes at least this many `LanguageOptions`. */
  TRANSCRIBE_LANGUAGE_OPTIONS_MIN: 2,
  /** CloudWatch Logs filter: events per page (the API's maximum; a page also holds at most 1 MB). */
  LOGS_PAGE_EVENTS: 10_000,
  /** A sparse filter returns empty pages with a next token: at most this many pages per query (its time bound is first). */
  LOGS_MAX_PAGES: 500,
} as const;
