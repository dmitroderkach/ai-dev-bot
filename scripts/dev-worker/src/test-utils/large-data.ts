/** Generated large data for the tests of the fast lane's paging. */

/** A Markdown file of at least `chars` characters: numbered "## N. …" sections with "### N.M …" ones and an emoji a line. */
export function largeMarkdown(chars: number): string {
  let text = '# Large file\n\nIntro 🙂\n';
  for (let section = 1; text.length < chars; section++) {
    text += `\n## ${section}. Section ${section}\n\n`;
    for (let part = 1; part <= 3; part++) {
      text += `### ${section}.${part} Part\n\n`;
      for (let line = 0; line < 20; line++)
        text += `Line ${section}.${part}.${line} 🙂 of the text\n`;
    }
  }
  return text;
}

/**
 * Every page of a paged tool: `read(offset)` until a page names no next one; the pages without their notes, joined.
 */
export async function allPages(
  read: (offset?: number) => string | Promise<string>
): Promise<{ text: string; pages: number }> {
  let text = '';
  let pages = 0;
  let offset: number | undefined;
  do {
    const page = await read(offset);
    const [note, ...rest] = page.split('\n');
    const body = rest.join('\n');
    const contentsEnd = body.indexOf('\n[The text:]\n');
    text += contentsEnd >= 0 ? body.slice(contentsEnd + '\n[The text:]\n'.length) : body;
    pages++;
    const next = /The next part:.* offset (\d+)\./.exec(note)?.[1];
    offset = next === undefined ? undefined : Number(next);
  } while (offset !== undefined);
  return { text, pages };
}
