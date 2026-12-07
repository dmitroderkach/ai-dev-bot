/** Telegram Bot API limits and timeouts (TelegramClient). */
export const TELEGRAM = {
  API_BASE: 'https://api.telegram.org',
  /** A message is split at this length (Telegram's limit is 4096; room for the split). */
  MAX_LENGTH: 4000,
  /** One JSON call; an upload (voice, photo, document) and a file download get longer. */
  CALL_TIMEOUT_MS: 15_000,
  UPLOAD_TIMEOUT_MS: 60_000,
  DOWNLOAD_TIMEOUT_MS: 60_000,
  /** Bot API upload limits: photos up to 10 MB, other files up to 50 MB; getFile downloads up to 20 MB. */
  PHOTO_MAX_BYTES: 10 * 1024 * 1024,
  FILE_MAX_BYTES: 50 * 1024 * 1024,
  PHOTO_EXTENSIONS: /\.(png|jpe?g|webp|gif)$/i,
  /** Telegram's answer to an edit that changes nothing: not a failure. */
  NOT_MODIFIED: 'message is not modified',
  /**
   * An edit Telegram refuses because the message is gone or can never be edited: a new message must be sent instead
   * (any other failure keeps the message: the next redraw edits it).
   */
  MESSAGE_GONE:
    /message to edit not found|message can't be edited|message not found|message_id_invalid|message identifier is not specified/i,
  /** Flood control (429): Telegram's `parameters.retry_after` says how long to wait; without it, this long. */
  TOO_MANY_REQUESTS: 429,
  RATE_LIMIT_DEFAULT_WAIT_MS: 5_000,
  /**
   * A call that must reach the chat (an answer, a question) waits out Telegram's flood control at most this long (and
   * never past the lane's deadline), at most RATE_LIMIT_RETRIES times; then it fails. Seen live: retry_after 117-238 s.
   */
  RATE_LIMIT_MAX_WAIT_MS: 5 * 60_000,
  RATE_LIMIT_RETRIES: 3,
  /** Final answers kept while Telegram is unavailable, sent once it answers again (the oldest dropped beyond). */
  HELD_ANSWERS_MAX: 5,
} as const;
