/** GitHub REST (GitHubClient, AppTokenProvider, GhCli). */
export const GITHUB = {
  API_BASE: 'https://api.github.com',
  API_VERSION: '2022-11-28',
  /** A file's contents as they are: the JSON answer carries none over 1 MB. */
  RAW_MEDIA_TYPE: 'application/vnd.github.raw+json',
  USER_AGENT: 'ai-dev-bot-dev-worker',
  /** An App JWT: issued a minute in the past (clock skew), valid for 9 minutes (GitHub allows 10). */
  JWT_BACKDATE_S: 60,
  JWT_LIFETIME_S: 540,
  /** An installation token lives an hour; it is reused until this long before it expires. */
  TOKEN_REUSE_MARGIN_MS: 10 * 60_000,
  /** One gh command at most this long. */
  GH_TIMEOUT_MS: 120_000,
  GH_MAX_BUFFER: 32 * 1024 * 1024,
  /** How much of gh's error output goes into the error. */
  GH_ERROR_CHARS: 300,
} as const;
