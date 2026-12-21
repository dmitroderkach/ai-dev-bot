import { describe, expect, it } from 'vitest';
import { allPages, largeMarkdown } from '../../../test-utils';
import { readDocument } from '../DocumentReader';
import { markdownSections, tableOfContents } from '../MarkdownSections';
import { PAGE_CHARS } from '../TextPages';

const LARGE_CHARS = 300_000;
/** What a page's note adds to the page at most. */
const NOTE_MAX = 500;
const WHAT = { what: 'docs/LARGE.md' };
const LARGE = largeMarkdown(LARGE_CHARS);

describe('DocumentReader', () => {
  it('gives a text that fits as it is', () => {
    expect(readDocument('# Plan X', {}, WHAT)).toBe('# Plan X');
    expect(readDocument('', {}, WHAT)).toBe('');
  });

  it('a 300k Markdown file: the size, a table of contents and the first page', () => {
    const page = readDocument(LARGE, {}, WHAT);
    expect(page.length).toBeLessThan(PAGE_CHARS + NOTE_MAX);
    expect(page).toMatch(
      new RegExp(
        `^\\[docs/LARGE\\.md: characters 0-\\d+ of ${LARGE.length}, lines 1-\\d+\\. The next part: offset \\d+\\.\\]`
      )
    );
    const entry = /^ {2}40\. Section 40 \(line (\d+), offset (\d+)\)$/m.exec(page);
    expect(LARGE.slice(Number(entry?.[2]))).toMatch(/^## 40\. Section 40\n/);
    expect(LARGE.split('\n')[Number(entry?.[1]) - 1]).toBe('## 40. Section 40');
    // The levels that did not fit are counted, not dropped silently
    expect(page).toMatch(/^\(\d+ more headings not listed\)$/m);
  });

  it('the pages, each within the budget, join to the original', async () => {
    const { text, pages } = await allPages((offset) => {
      const page = readDocument(LARGE, { offset }, WHAT);
      expect(page.length).toBeLessThan(PAGE_CHARS + NOTE_MAX);
      return page;
    });
    expect(text).toBe(LARGE);
    expect(pages).toBeGreaterThan(LARGE_CHARS / PAGE_CHARS);
  });

  it('a single long line of emoji is paged without cutting one', async () => {
    const line = `x${'🙂'.repeat(PAGE_CHARS)}`;
    expect(
      (await allPages((offset) => readDocument(line, { offset }, { what: 'a.json' }))).text
    ).toBe(line);
  });

  it('section: the heading with its subsections; a long one is paged within itself', async () => {
    const section = readDocument(LARGE, { section: '20' }, WHAT);
    expect(section).toMatch(
      /section "20\. Section 20" \(\d+-\d+\)\. This is the end of the section\.\]/
    );
    expect(section).toMatch(/### 20\.3 Part/);
    expect(section).not.toMatch(/## 21\./);
    expect(readDocument(LARGE, { section: '## 20.1 Part' }, WHAT)).toMatch(/Line 20\.1\.19/);
    // The whole file is the section of its only first-level heading
    const { text } = await allPages((offset) =>
      readDocument(LARGE, { section: 'large file', offset }, WHAT)
    );
    expect(text).toBe(LARGE);
  });

  it('several sections of a name are said, a missing one gives the headings', () => {
    const text = '# A\n\n## Steps\n\none\n\n# B\n\n## Steps\n\ntwo\n';
    expect(readDocument(text, { section: 'steps' }, WHAT)).toMatch(
      /1 more section\(s\) match: line 9 \(offset 25\)\.\]\n## Steps\n\none/
    );
    expect(readDocument(text, { section: 'nope' }, WHAT)).toMatch(
      /no section "nope"\. Its headings:\]\nA \(line 1, offset 0\)\n {2}Steps/
    );
    expect(readDocument('plain', { section: 'x' }, { what: 'a.txt' })).toMatch(
      /no Markdown headings/
    );
  });

  it('says when the offset is past the end; a smaller limit gives a smaller page', () => {
    expect(readDocument(LARGE, { offset: LARGE.length }, WHAT)).toMatch(/is past the end/);
    expect(readDocument(LARGE, { offset: 0, limit: 1000 }, WHAT).length).toBeLessThan(
      1000 + NOTE_MAX
    );
  });

  it('a "#" line inside fenced code is not a heading', () => {
    const text = '# A\n```sh\n# comment\n```\n~~~\n```\n# still code\n~~~\n## B\n';
    expect(markdownSections(text).map(({ title, line }) => [title, line])).toEqual([
      ['A', 1],
      ['B', 9],
    ]);
  });

  it('a table of contents of one level too long for its budget says how many headings it left out', () => {
    const text = Array.from({ length: 100 }, (_, i) => `# Heading ${i}`).join('\n');
    const contents = tableOfContents(markdownSections(text), 500);
    expect(contents.length).toBeLessThan(600);
    expect(contents).toMatch(/\(\d+ more headings not listed\)$/);
  });
});
