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
  /** Sent instead of an empty text (Telegram refuses empty messages). */
  EMPTY_TEXT: '(порожня відповідь)',
  /** Telegram's answer to an edit that changes nothing: not a failure. */
  NOT_MODIFIED: 'message is not modified',
} as const;
