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
  /** CloudWatch Logs filter: events asked for per wanted event, and the bounds of one query. */
  LOGS_FETCH_FACTOR: 3,
  LOGS_MIN_EVENTS: 300,
  LOGS_MAX_EVENTS: 1500,
  /** A sparse filter returns empty pages with a next token: at most this many pages per query. */
  LOGS_MAX_PAGES: 50,
} as const;
