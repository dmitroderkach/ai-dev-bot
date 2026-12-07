/**
 * Telegram rendering without side effects: Markdown of a plan → Telegram HTML messages (parse_mode HTML): headings in
 * bold, lists with bullets, code in <code> / <pre>, tables as aligned monospace blocks, long sections folded into
 * expandable blockquotes; callback data of the buttons. The keyboards themselves: utils/*Keyboards.ts.
 */

import type { Translator } from '../../i18n/Translator';

/** Telegram allows 4096 characters per message; HTML tags count too, so keep a margin. */
export const HTML_CHUNK_MAX = 3800;
/** A section with more lines than this is folded into an expandable blockquote (tap to expand). */
export const FOLD_SECTION_LINES = 8;
/** Telegram limits callback_data to 64 bytes. */
export const CALLBACK_DATA_MAX = 64;
const PRE_OPEN = '<pre>';
const PRE_CLOSE = '</pre>';
/** Room left in a cut piece for the <pre></pre> around it. */
const PRE_ROOM = PRE_OPEN.length + PRE_CLOSE.length;
/** An HTML entity is at most this long ("&amp;" and the like): never cut inside one. */
const ENTITY_MAX = 8;
const PLAN_TITLE_MAX = 120;
const SLUG_MAX = 50;
const STAMP_CHARS = 16;

export const escapeHtml = (text: unknown): string =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Inline Markdown (code, bold, italic, links) of one line → Telegram HTML; everything else is escaped. */
export function inlineHtml(text: string): string {
  const codes: string[] = [];
  // Code spans first: nothing inside them is formatted
  let out = String(text).replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = escapeHtml(out)
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
      (_, label: string, url: string) => `<a href="${url}">${label}</a>`
    )
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/__(.+?)__/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,:;!?]|$)/g, '$1<i>$2</i>')
    .replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s).,:;!?]|$)/g, '$1<i>$2</i>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>');
  // eslint-disable-next-line no-control-regex
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)]);
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** A Markdown table → aligned monospace lines (Telegram has no tables). */
export function tableText(lines: string[]): string {
  const rows = lines
    .filter((line) => !TABLE_RULE.test(line))
    .map((line) =>
      line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim().replace(/\*\*|`/g, ''))
    );
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, [...cell].length)));
  }
  const out = rows.map((row) =>
    row
      .map((cell, i) => cell + ' '.repeat(widths[i] - [...cell].length))
      .join(' │ ')
      .trimEnd()
  );
  if (out.length > 1) {
    out.splice(1, 0, widths.map((w) => '─'.repeat(w)).join('─┼─'));
  }
  return out.join('\n');
}

/** One self-contained piece of Telegram HTML; `heading` marks a section start (its level). */
export interface HtmlBlock {
  html: string;
  heading?: number;
}

/**
 * Markdown → blocks of Telegram HTML, each a self-contained piece (tags never span two blocks), so the messages can
 * be cut between blocks.
 */
export function markdownBlocks(markdown: string): HtmlBlock[] {
  const lines = String(markdown).replace(/\r\n/g, '\n').split('\n');
  const blocks: HtmlBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      blocks.push({ html: `<pre>${escapeHtml(code.join('\n'))}</pre>` });
      continue;
    }
    if (TABLE_ROW.test(line)) {
      const table: string[] = [];
      for (; i < lines.length && TABLE_ROW.test(lines[i]); i++) table.push(lines[i]);
      i--;
      blocks.push({ html: `<pre>${escapeHtml(tableText(table))}</pre>` });
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (heading) {
      const text = inlineHtml(heading[2].replace(/\s*#+\s*$/, ''));
      blocks.push({
        html: heading[1].length <= 2 ? `<b>${text}</b>` : `<b><i>${text}</i></b>`,
        heading: heading[1].length,
      });
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push({ html: '──────────' });
      continue;
    }
    const bullet = line.match(/^(\s*)[-*+]\s+(\[[ xX]\]\s+)?(.*)$/);
    if (bullet) {
      const depth = Math.floor(bullet[1].replace(/\t/g, '  ').length / 2);
      const box = bullet[2] ? (/x/i.test(bullet[2]) ? '☑️ ' : '⬜ ') : '';
      blocks.push({
        html: `${'   '.repeat(depth)}${depth ? '◦' : '•'} ${box}${inlineHtml(bullet[3])}`,
      });
      continue;
    }
    const numbered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (numbered) {
      const depth = Math.floor(numbered[1].replace(/\t/g, '  ').length / 2);
      blocks.push({
        html: `${'   '.repeat(depth)}<b>${numbered[2]}.</b> ${inlineHtml(numbered[3])}`,
      });
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      blocks.push({ html: `┃ <i>${inlineHtml(quote[1])}</i>` });
      continue;
    }
    blocks.push({ html: line.trim() ? inlineHtml(line.trim()) : '' });
  }
  // Collapse runs of empty lines
  return blocks.filter((block, i) => block.html || (i > 0 && blocks[i - 1].html));
}

/** Cut a block too long for one message (a huge code block or paragraph) into pieces that each fit. */
function splitBlock(html: string, max: number): string[] {
  if (html.length <= max) return [html];
  const pre = html.startsWith(PRE_OPEN);
  const body = pre ? html.slice(PRE_OPEN.length, -PRE_CLOSE.length) : html;
  const pieces: string[] = [];
  let rest = body;
  while (rest.length) {
    let cut = rest.length <= max - PRE_ROOM ? rest.length : rest.lastIndexOf('\n', max - PRE_ROOM);
    if (cut <= 0) cut = max - PRE_ROOM;
    // Never cut inside an HTML entity or tag
    const amp = rest.lastIndexOf('&', cut);
    if (amp > cut - ENTITY_MAX && rest.indexOf(';', amp) >= cut) cut = amp;
    const lt = rest.lastIndexOf('<', cut);
    if (!pre && lt > rest.lastIndexOf('>', cut)) cut = lt || cut;
    pieces.push(pre ? `${PRE_OPEN}${rest.slice(0, cut)}${PRE_CLOSE}` : rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  return pieces;
}

/**
 * A plan (Markdown) → Telegram HTML messages. The title line goes first; every section (## heading) whose body is
 * longer than FOLD_SECTION_LINES lines is folded into an expandable blockquote.
 */
export function planMessages(markdown: string, header: string, max = HTML_CHUNK_MAX): string[] {
  const blocks = markdownBlocks(markdown);
  // Sections: a heading and the blocks up to the next heading of the same or a higher level
  const sections: { heading: string | null; body: string[] }[] = [];
  let current: { heading: string | null; body: string[] } = { heading: null, body: [] };
  for (const block of blocks) {
    if (block.heading && block.heading <= 2) {
      if (current.heading || current.body.length) sections.push(current);
      current = { heading: block.html, body: [] };
    } else {
      current.body.push(block.html);
    }
  }
  if (current.heading || current.body.length) sections.push(current);

  // Units of a message: { text, sep } (sep: the separator before it when it joins the message being built)
  const units: { text: string; sep: string }[] = [{ text: header, sep: '' }];
  for (const section of sections) {
    const body = section.body.join('\n').replace(/^\n+|\n+$/g, '');
    const lines = body ? body.split('\n').length : 0;
    const fold = section.heading && lines > FOLD_SECTION_LINES;
    const whole = [
      section.heading ?? '',
      fold ? `<blockquote expandable>${body}</blockquote>` : body,
    ]
      .filter(Boolean)
      .join('\n');
    if (whole.length <= max) {
      units.push({ text: whole, sep: '\n\n' });
      continue;
    }
    // Too long for one message: block by block (a block too long itself is cut into pieces)
    if (section.heading) units.push({ text: section.heading, sep: '\n\n' });
    for (const block of section.body) {
      for (const piece of splitBlock(block, max)) units.push({ text: piece, sep: '\n' });
    }
  }

  const messages: string[] = [];
  let message = '';
  for (const { text, sep } of units) {
    const next = message ? `${message}${sep}${text}` : text;
    if (next.length <= max) {
      message = next;
      continue;
    }
    if (message) messages.push(message);
    message = text;
  }
  if (message) messages.push(message);
  return messages;
}

/** The first heading of a plan (its title), else its first line, plain text ("Plan" in the chat language for none). */
export function planTitle(i18n: Translator, markdown: string): string {
  const lines = String(markdown)
    .split('\n')
    .map((line) => line.trim());
  const heading = lines.find((line) => /^#{1,3}\s+\S/.test(line));
  const title = (heading ?? lines.find(Boolean) ?? i18n.t('chat.planTitle'))
    .replace(/^#+\s*/, '')
    .replace(/[*_`]/g, '');
  return title.slice(0, PLAN_TITLE_MAX);
}

/** "2026-11-09T14-05-plan-title" for the S3 key of a plan. */
export function planSlug(title: string, date: Date = new Date()): string {
  const stamp = date.toISOString().slice(0, STAMP_CHARS).replace(/:/g, '-');
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX);
  return slug ? `${stamp}-${slug}` : stamp;
}

/** Callback data "<kind>:<id>:<value>" (kind: q question, p plan, perm permission, mode, plans, …). */
export function callbackData(...parts: (string | number | undefined)[]): string {
  const data = parts.join(':');
  if (Buffer.byteLength(data) > CALLBACK_DATA_MAX)
    throw new Error(`callback data too long: ${data}`);
  return data;
}

/** A button press's callback data, parsed. */
export interface ParsedCallback {
  kind: string;
  id: string;
  value: string;
}

export function parseCallback(data: unknown): ParsedCallback {
  const [kind, id, ...rest] = String(data ?? '').split(':');
  return { kind, id, value: rest.join(':') };
}
