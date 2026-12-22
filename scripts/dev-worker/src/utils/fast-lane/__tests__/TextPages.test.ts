import { describe, expect, it } from 'vitest';
import {
  characterStart,
  githubPageNote,
  listPage,
  PAGE_CHARS,
  pageRange,
  splitRange,
  wholeNumber,
} from '../TextPages';

const EMOJI = '🙂';
const PIECE = 101;
const PER_PAGE = 30;
const ITEMS = Array.from({ length: 75 }, (_, i) => `item-${i}`);

/** Half a character anywhere in a text. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('TextPages', () => {
  it('splits a text without a line break into pieces that never cut a character and join to the original', () => {
    const text = EMOJI.repeat(1000);
    const pieces = splitRange(text, { start: 0, end: text.length }, PIECE).map(({ start, end }) =>
      text.slice(start, end)
    );
    expect(pieces.join('')).toBe(text);
    expect(pieces.every((piece) => piece.length <= PIECE && !LONE_SURROGATE.test(piece))).toBe(
      true
    );
  });

  it('ends a piece at a line when one ends near', () => {
    const text = `${'x'.repeat(80)}\n${'y'.repeat(200)}`;
    expect(splitRange(text, { start: 0, end: text.length }, PIECE)[0]).toEqual({
      start: 0,
      end: 81,
    });
    // A line end too far back would make a short page: cut within the line
    const late = `x\n${'y'.repeat(200)}`;
    expect(splitRange(late, { start: 0, end: late.length }, PIECE)[0].end).toBe(PIECE);
  });

  it('a page starts at a character, stays within its range and its limit', () => {
    const text = EMOJI.repeat(1000);
    expect(characterStart(text, 3)).toBe(2);
    expect(pageRange(text, { start: 0, end: 900 }, { offset: 3, limit: 300 }, PAGE_CHARS)).toEqual({
      start: 2,
      end: 302,
    });
    expect(pageRange(text, { start: 10, end: 900 }, { offset: 5 }, PAGE_CHARS)).toEqual({
      start: 10,
      end: 900,
    });
  });

  it('wholeNumber: the fallback for nothing or no number, within the bounds', () => {
    const bounds = { fallback: 7, min: 1, max: 10 };
    expect([undefined, null, '', 'x', 0, 2.9, '4', 99].map((v) => wholeNumber(v, bounds))).toEqual([
      7, 7, 7, 7, 1, 2, 4, 10,
    ]);
  });

  describe('listPage', () => {
    const request = { what: 'items', perPage: PER_PAGE };

    it('gives a short list as it is and pages a longer one to its end', () => {
      expect(listPage(['a', 'b'], request)).toBe('a\nb');
      const seen: string[] = [];
      for (let offset: number | null = 0; offset !== null;) {
        const lines: string[] = listPage(ITEMS, { ...request, offset }).split('\n');
        const note = String(lines.pop());
        seen.push(...lines);
        const next: string | undefined = /offset (\d+)/.exec(note)?.[1];
        offset = next ? Number(next) : null;
      }
      expect(seen).toEqual(ITEMS);
      expect(listPage(ITEMS, request)).toMatch(
        /\[items 1-30 of 75\. The next ones: offset 30\.\]$/
      );
      expect(listPage(ITEMS, { ...request, offset: 80 })).toBe(
        '[items: offset 80 is past the end, there are 75.]'
      );
    });

    it('newest: counts back from the end, a page in the list order', () => {
      const page = listPage(ITEMS, { what: 'lines', perPage: 2, offset: 1, newest: true });
      expect(page).toBe(
        'item-72\nitem-73\n[lines 2-3 of 75, counted from the newest. Older ones: offset 3.]'
      );
    });

    it('stops at the size of a page, never within an item', () => {
      const long = Array.from({ length: 5 }, () => 'x'.repeat(PAGE_CHARS / 2 - 1));
      expect(listPage(long, request)).toMatch(/items 1-2 of 5\. The next ones: offset 2/);
    });
  });

  it('githubPageNote: "N of M" with a total, "may be more" on a full page without one', () => {
    const page = { what: 'runs', page: 1, perPage: 10, count: 10 };
    expect(githubPageNote({ ...page, total: 45 })).toBe(
      '[runs 1-10 of 45. The next ones: page 2.]'
    );
    expect(githubPageNote({ ...page, page: 5, count: 5, total: 45 })).toBe(
      '[runs 41-45 of 45. This is the end.]'
    );
    expect(githubPageNote(page)).toBe('[runs 1-10. There may be more: page 2.]');
    expect(githubPageNote({ ...page, count: 3 })).toBeNull();
    expect(githubPageNote({ ...page, total: 10 })).toBeNull();
    expect(githubPageNote({ ...page, page: 9, count: 0, total: 45 })).toBe(
      '[runs: nothing on page 9, 45 in all.]'
    );
  });
});
