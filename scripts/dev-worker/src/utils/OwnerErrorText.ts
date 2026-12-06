/**
 * What the owner reads in the chat when something failed: a short reason in plain words, never the raw error (stack
 * traces, SDK diagnostics such as "[ede_diagnostic] result_type=user …", JSON bodies). The raw error goes to the log
 * at the same place (the owner, 2026-12-05: "no technical messages in the chat in this format").
 */

import type { PlainTextKey } from '../i18n/catalogues';
import type { Translator } from '../i18n/Translator';

/** A reason of the catalogue. */
type ReasonKey = Extract<PlainTextKey, `chat.reason${string}`>;

/** Plain-words reasons (catalogue keys), first match wins (tested against the error's message and name). */
const REASONS: [RegExp, ReasonKey][] = [
  [/timed? ?out|ETIMEDOUT|AbortError|aborted/i, 'chat.reasonTimeout'],
  [
    /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network/i,
    'chat.reasonNetwork',
  ],
  [/\b429\b|throttl|rate.?limit|too many requests/i, 'chat.reasonRateLimit'],
  [/\b529\b|overloaded/i, 'chat.reasonOverloaded'],
  [/\b5\d\d\b|unavailable|bad gateway|internal server error/i, 'chat.reasonUnavailable'],
  [
    /\b40[13]\b|AccessDenied|Unauthorized|Forbidden|permission|not authorized|authentication/i,
    'chat.reasonAccessDenied',
  ],
  [/\b404\b|NoSuchKey|not found|ENOENT|no such file/i, 'chat.reasonNotFound'],
  [/ENOSPC|no space left/i, 'chat.reasonDiskFull'],
  [/prompt is too long|context (?:length|window)/i, 'chat.reasonContextFull'],
];

/**
 * A short reason for the chat (in the chat language), from an error, an error's text or the SDK's `errors` of a failed
 * turn.
 */
export function ownerReason(i18n: Translator, error: unknown): string {
  const text = Array.isArray(error)
    ? error.map(String).join(' ')
    : error instanceof Error
      ? `${error.name} ${error.message}`
      : String(error ?? '');
  const found = REASONS.find(([pattern]) => pattern.test(text));
  return i18n.t('chat.reasonWithDetails', {
    reason: i18n.t(found ? found[1] : 'chat.reasonUnknown'),
  });
}
