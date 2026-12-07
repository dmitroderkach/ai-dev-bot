import { TELEGRAM } from '../../constants/telegram';

/** Split a text at Telegram's message limit, at a line break where there is one. */
export function splitMessage(text: string, limit: number = TELEGRAM.MAX_LENGTH): string[] {
  const chunks: string[] = [];
  for (let rest = text.trim(); rest.length > 0;) {
    let cut = rest.length <= limit ? rest.length : rest.lastIndexOf('\n', limit);
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return chunks;
}

/** Strip Telegram HTML to plain text (the fallback when Telegram refuses the markup). */
export function htmlToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
