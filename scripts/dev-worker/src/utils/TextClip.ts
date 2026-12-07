/**
 * Text cut for the chat without breaking characters: JavaScript strings count UTF-16 units, so a plain `slice` can
 * split an emoji (a surrogate pair) and leave half of it, which Telegram refuses ("strings must be encoded in UTF-8").
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` without lone surrogates (half of a character cut elsewhere). */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, '');
}

/** `text` (any value) trimmed, at most `max` characters with "…" when it was longer, never half a character. */
export function clipText(text: unknown, max: number): string {
  const value = wellFormed(String(text ?? '').trim());
  return value.length > max ? `${cutText(value, max - 1)}…` : value;
}

/** `text` (any value) at most `max` characters, never half a character; a cut one says how many more there were. */
export function clipCounted(text: unknown, max: number): string {
  const value = wellFormed(String(text ?? ''));
  return value.length > max
    ? `${cutText(value, max)}\n… (${value.length - max} more characters)`
    : value;
}

/** At most `max` UTF-16 units of `text`, never ending in half a character; lone surrogates dropped. */
export function cutText(text: string, max: number): string {
  const value = wellFormed(text);
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return value.slice(0, Math.max(0, end));
}
