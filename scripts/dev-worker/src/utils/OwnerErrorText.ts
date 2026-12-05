/**
 * What the owner reads in the chat when something failed: a short reason in plain words, never the raw error (stack
 * traces, SDK diagnostics such as "[ede_diagnostic] result_type=user …", JSON bodies). The raw error goes to the log
 * at the same place (the owner, 2026-12-05: "no technical messages in the chat in this format").
 */

/** Plain-words reasons, first match wins (tested against the error's message and name). */
const REASONS: [RegExp, string][] = [
  [/timed? ?out|ETIMEDOUT|AbortError|aborted/i, 'не відповіло вчасно'],
  [
    /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network/i,
    "обрив зв'язку",
  ],
  [/\b429\b|throttl|rate.?limit|too many requests/i, 'забагато запитів, ліміт'],
  [/\b529\b|overloaded/i, 'сервіс перевантажений'],
  [/\b5\d\d\b|unavailable|bad gateway|internal server error/i, 'сервіс тимчасово недоступний'],
  [
    /\b40[13]\b|AccessDenied|Unauthorized|Forbidden|permission|not authorized|authentication/i,
    'немає доступу',
  ],
  [/\b404\b|NoSuchKey|not found|ENOENT|no such file/i, 'не знайдено'],
  [/ENOSPC|no space left/i, 'закінчилось місце на диску'],
  [
    /prompt is too long|context (?:length|window)/i,
    'контекст переповнений: стисни його через /compact',
  ],
];

/** The default when nothing is recognised. */
export const UNKNOWN_REASON = 'внутрішня помилка';

/** A short reason for the chat, from an error, an error's text or the SDK's `errors` of a failed turn. */
export function ownerReason(error: unknown): string {
  const text = Array.isArray(error)
    ? error.map(String).join(' ')
    : error instanceof Error
      ? `${error.name} ${error.message}`
      : String(error ?? '');
  const found = REASONS.find(([pattern]) => pattern.test(text));
  return `${found ? found[1] : UNKNOWN_REASON} (деталі в логах)`;
}
