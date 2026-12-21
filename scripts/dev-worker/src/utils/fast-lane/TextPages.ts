/**
 * Paging of what the fast lane's tools return: a result over the budget is never cut silently, it says how much there
 * is, which part this is and how to get the next one. Text is paged by characters (`offset`, `limit`: JavaScript string
 * positions, so one long line is paged too), lists by items (`offset`) or by GitHub's pages (`page`).
 */
import { clipCounted } from '../telegram/TextClip';

/**
 * One result at most this long: Claude Code itself moves a tool result over about 50,000 characters into a file, which
 * the fast lane's session (no file tools) cannot open (measured on 2.1.354).
 */
export const PAGE_CHARS = 30_000;
/** The smallest page a caller may ask for. */
const PAGE_MIN_CHARS = 200;
/** A piece ends at a line's end when there is one in its last part (this share of it). */
const LINE_END_SHARE = 0.5;

/** A caller's (the model's) paging arguments, unchecked. */
export interface PageRequest {
  offset?: unknown;
  limit?: unknown;
}

/** A part of a text: from `start` up to (not including) `end`. */
export interface TextRange {
  start: number;
  end: number;
}

/** `value` as a whole number within min..max; `fallback` for anything that is not a number. */
export function wholeNumber(
  value: unknown,
  { fallback, min, max }: { fallback: number; min: number; max: number }
): number {
  const number =
    value === undefined || value === null || value === '' ? NaN : Math.floor(Number(value));
  return Number.isNaN(number) ? fallback : Math.min(Math.max(number, min), max);
}

/** `index`, moved back by one when it would split a character (a surrogate pair). */
export function characterStart(text: string, index: number): number {
  const isLow = /[\uDC00-\uDFFF]/.test(text.charAt(index));
  return isLow && /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) ? index - 1 : index;
}

/** Where a piece of at most `max` characters from `start` ends: at a line's end when one is near, never in a character. */
export function pieceEnd(text: string, start: number, max: number, end = text.length): number {
  const hard = start + max;
  if (hard >= end) return end;
  const lineEnd = text.lastIndexOf('\n', hard - 1) + 1;
  if (lineEnd > start + max * LINE_END_SHARE) return lineEnd;
  return Math.max(characterStart(text, hard), start + 1);
}

/** A range of a text in consecutive pieces of at most `max` characters. */
export function splitRange(text: string, range: TextRange, max: number): TextRange[] {
  const pieces: TextRange[] = [];
  for (let start = range.start; start < range.end;) {
    const end = pieceEnd(text, start, max, range.end);
    pieces.push({ start, end });
    start = end;
  }
  return pieces;
}

/** The page of `range` a request asks for, at most `max` characters. */
export function pageRange(
  text: string,
  range: TextRange,
  request: PageRequest,
  max: number
): TextRange {
  const asked = wholeNumber(request.offset, {
    fallback: range.start,
    min: range.start,
    max: range.end,
  });
  const start = characterStart(text, asked);
  const size = wholeNumber(request.limit, { fallback: max, min: PAGE_MIN_CHARS, max });
  return { start, end: pieceEnd(text, start, size, range.end) };
}

/** How a list is paged: items to skip, items a page, and whose list it is ("saved plans"). */
export interface ListRequest {
  what: string;
  offset?: unknown;
  perPage: number;
  /** The newest items (the last ones) first: `offset` counts back from the end; a page keeps the list's order. */
  newest?: boolean;
}

/**
 * A page of a list, one item a line: at most `perPage` items and PAGE_CHARS characters. The whole list comes without a
 * note; a part of it ends with "31-60 of 75" and the offset of the next page.
 */
export function listPage(
  items: string[],
  { what, offset, perPage, newest = false }: ListRequest
): string {
  const start = wholeNumber(offset, { fallback: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
  const ordered = newest ? [...items].reverse() : items;
  if (start >= ordered.length && start > 0)
    return `[${what}: offset ${start} is past the end, there are ${ordered.length}.]`;
  const shown: string[] = [];
  let chars = 0;
  for (const item of ordered.slice(start, start + perPage)) {
    const line = clipCounted(item, PAGE_CHARS);
    if (shown.length && chars + line.length > PAGE_CHARS) break;
    shown.push(line);
    chars += line.length + 1;
  }
  const end = start + shown.length;
  if (newest) shown.reverse();
  if (shown.length === ordered.length) return shown.join('\n');
  const which = newest
    ? `${start + 1}-${end} of ${ordered.length}, counted from the newest`
    : `${start + 1}-${end} of ${ordered.length}`;
  const next = newest ? 'Older ones' : 'The next ones';
  return `${shown.join('\n')}\n[${what} ${which}.${end < ordered.length ? ` ${next}: offset ${end}.` : ' This is the end.'}]`;
}

/** GitHub's page number of a request (1 without one). */
export const pageNumber = (page: unknown): number =>
  wholeNumber(page, { fallback: 1, min: 1, max: Number.MAX_SAFE_INTEGER });

/**
 * The note under a page of a GitHub listing, null when it is all there is: with `total` "11-20 of 45"; without one
 * (GitHub does not say) a full page may have more behind it.
 */
export function githubPageNote({
  what,
  page,
  perPage,
  count,
  total,
}: {
  what: string;
  page: number;
  perPage: number;
  count: number;
  total?: number;
}): string | null {
  const first = (page - 1) * perPage;
  if (!count)
    return `[${what}: nothing on page ${page}${total === undefined ? '' : `, ${total} in all`}.]`;
  const last = first + count;
  const more = total === undefined ? count >= perPage : last < total;
  if (!more && page === 1) return null;
  const which = `${first + 1}-${last}${total === undefined ? '' : ` of ${total}`}`;
  if (!more) return `[${what} ${which}. This is the end.]`;
  return `[${what} ${which}. ${total === undefined ? 'There may be more' : 'The next ones'}: page ${page + 1}.]`;
}
