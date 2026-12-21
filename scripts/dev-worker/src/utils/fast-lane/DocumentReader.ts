/** Reading one text (a file, a plan, a memory, an attachment) by pages and, for Markdown, by sections. */
import { wellFormed } from '../telegram/TextClip';
import { findSections, markdownSections, tableOfContents } from './MarkdownSections';
import { PAGE_CHARS, pageRange, type PageRequest, type TextRange } from './TextPages';

/** At most this much of a page is the table of contents. */
const CONTENTS_CHARS = 8000;
/** Other sections of the same name listed at most. */
const OTHERS_SHOWN = 10;
const MARKDOWN_FILE = /\.(md|mdc|markdown)$/i;

/** What part of a document is asked for, as the model gives it. */
export interface DocumentRequest extends PageRequest {
  section?: unknown;
}

/** The section a request names (the whole text without one); null when there is no such section. */
export function requestedRange(text: string, section: unknown): TextRange | null {
  if (!String(section ?? '').trim()) return { start: 0, end: text.length };
  return findSections(markdownSections(text), section)[0] ?? null;
}

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/**
 * The part of a trusted text a tool returns. All of it as it is when it fits; otherwise a page with a note in front:
 * the total size, the range and the offset of the next part. The first page of a long Markdown text (or section) starts
 * with its table of contents. Offsets always count from the start of the whole text, also within a section.
 */
export function readDocument(
  text: string,
  request: DocumentRequest,
  { what, chars = PAGE_CHARS }: { what: string; chars?: number }
): string {
  const markdown = MARKDOWN_FILE.test(what);
  const name = String(request.section ?? '').trim();
  const sections = markdown || name ? markdownSections(text) : [];
  const found = name ? findSections(sections, name) : [];
  if (name && !found.length)
    return [
      `[${what}: no section "${name}".${sections.length ? ' Its headings:' : ' It has no Markdown headings: read it by offset.'}]`,
      ...(sections.length ? [tableOfContents(sections, CONTENTS_CHARS)] : []),
    ].join('\n');
  const range = found[0] ?? { start: 0, end: text.length };
  const asked = request.offset !== undefined && request.offset !== null;
  if (asked && Number(request.offset) >= range.end && range.end > 0)
    return `[${what}: offset ${Number(request.offset)} is past the end${name ? ' of the section' : ''} (${range.end} of ${text.length} characters).]`;
  const inside = sections.filter(({ start }) => start >= range.start && start < range.end);
  const paged = !asked && range.end - range.start > chars && inside.length > 1;
  const contents = paged ? tableOfContents(inside, Math.min(CONTENTS_CHARS, chars / 2)) : '';
  const page = pageRange(text, range, request, Math.max(chars, limitOf(request)) - contents.length);
  const shown = wellFormed(text.slice(page.start, page.end));
  if (page.start === 0 && page.end === text.length && !name) return shown;
  const lines = `lines ${lineAt(text, page.start)}-${lineAt(text, Math.max(page.start, page.end - 1))}`;
  const others = found
    .slice(1, 1 + OTHERS_SHOWN)
    .map(({ line, start }) => `line ${line} (offset ${start})`);
  const next =
    page.end < range.end
      ? `The next part: ${name ? `the same section, ` : ''}offset ${page.end}.`
      : `This is the end${name ? ' of the section' : ''}.`;
  return [
    `[${what}: characters ${page.start}-${page.end} of ${text.length}, ${lines}${name ? `, section "${found[0].title}" (${range.start}-${range.end})` : ''}. ${next}${others.length ? ` ${found.length - 1} more section(s) match: ${others.join(', ')}.` : ''}]`,
    ...(contents ? ['Table of contents:', contents, '', '[The text:]'] : []),
    shown,
  ].join('\n');
}

/** A larger page than the tool's own default when it is asked for, never over PAGE_CHARS. */
const limitOf = ({ limit }: PageRequest): number => Math.min(Number(limit) || 0, PAGE_CHARS);
