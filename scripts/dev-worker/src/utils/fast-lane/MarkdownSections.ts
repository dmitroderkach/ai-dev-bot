/** The headings of a Markdown file: its table of contents and its sections (a heading with everything below it). */
import type { TextRange } from './TextPages';

const LEVEL_MAX = 6;
/** A longer line is not a heading. */
const HEADING_LINE_MAX = 500;
const TITLE_SHOWN_MAX = 120;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]/;

/** A heading and its section: from the heading's line to the next heading of the same or a higher level. */
export interface MarkdownSection extends TextRange {
  level: number;
  title: string;
  /** The heading's line number (from 1). */
  line: number;
}

/** The sections of a Markdown text in order; "#" lines inside fenced code are not headings. */
export function markdownSections(text: string): MarkdownSection[] {
  const sections: MarkdownSection[] = [];
  const open: MarkdownSection[] = [];
  let fence: string | null = null;
  let start = 0;
  for (const [index, line] of text.split('\n').entries()) {
    const mark = FENCE.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    // A closing fence is as long as the opening one and has nothing after it
    else if (mark && fence && mark.startsWith(fence) && line.trim() === mark) fence = null;
    const level =
      fence || line.length > HEADING_LINE_MAX ? 0 : (HEADING.exec(line)?.[1].length ?? 0);
    if (level) {
      while (open.length && open[open.length - 1].level >= level)
        (open.pop() as MarkdownSection).end = start;
      const title = line.trim().slice(level).trim();
      const section = { level, title, line: index + 1, start, end: text.length };
      sections.push(section);
      open.push(section);
    }
    start += line.length + 1;
  }
  return sections;
}

const plain = (title: string): string =>
  title.replace(/^#+/, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The sections a request names, the best kind of match only: the exact heading, else headings that start with it as a
 * word ("20" finds "20. Release", not "200 …"), else headings that contain it.
 */
export function findSections(sections: MarkdownSection[], name: unknown): MarkdownSection[] {
  const wanted = plain(String(name ?? ''));
  if (!wanted) return [];
  const matches = (test: (title: string) => boolean) => {
    const found = sections.filter((section) => test(plain(section.title)));
    // A subsection of a match comes with it
    return found.filter(
      ({ start }) => !found.some((outer) => outer.start < start && start < outer.end)
    );
  };
  const exact = matches((title) => title === wanted);
  if (exact.length) return exact;
  const prefix = matches(
    (title) => title.startsWith(wanted) && !/[\p{L}\p{N}]/u.test(title.charAt(wanted.length))
  );
  return prefix.length ? prefix : matches((title) => title.includes(wanted));
}

/**
 * The table of contents, one heading a line with its line number and offset, at most `max` characters: the deepest
 * levels are left out first, then the last headings; what is left out is counted.
 */
export function tableOfContents(sections: MarkdownSection[], max: number): string {
  const render = (shown: MarkdownSection[]) =>
    shown.map(
      ({ level, title, line, start }) =>
        `${'  '.repeat(level - 1)}${title.slice(0, TITLE_SHOWN_MAX)} (line ${line}, offset ${start})`
    );
  const size = (lines: string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
  const top = Math.min(...sections.map(({ level }) => level));
  let shown = sections;
  for (let deepest = LEVEL_MAX; deepest > top && size(render(shown)) > max; deepest--)
    shown = sections.filter(({ level }) => level < deepest);
  const lines = render(shown);
  while (lines.length && size(lines) > max) lines.pop();
  const left = sections.length - lines.length;
  return [...lines, ...(left ? [`(${left} more headings not listed)`] : [])].join('\n');
}
