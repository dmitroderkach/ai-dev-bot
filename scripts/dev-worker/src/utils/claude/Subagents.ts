/**
 * Subagents in the worker's /agents view: which SDK message starts one, and the main agent's answer without what the
 * owner has just read in a subagent's view.
 */

/** Text for comparing: lowercase, no Markdown punctuation, single spaces. */
const comparable = (text: unknown): string =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[*_`#>|~[\]()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const REPEAT_MIN_CHARS = 20;
const REPEAT_MIN_WORDS = 6;
const REPEAT_SHARE = 0.85;

/**
 * The main agent's answer without the paragraphs that repeat a subagent's final message the owner has just seen in
 * its view (/agents).
 */
export function withoutRepeated(answer: unknown, seen: unknown): string {
  const source = comparable(seen);
  if (!source) return String(answer ?? '').trim();
  const sourceWords = new Set(source.split(' '));
  return String(answer ?? '')
    .split(/\n\s*\n/)
    .filter((paragraph) => {
      const text = comparable(paragraph);
      if (!text) return false;
      if (text.length >= REPEAT_MIN_CHARS && source.includes(text)) return false;
      const words = text.split(' ');
      const repeated = words.filter((word) => sourceWords.has(word)).length;
      return !(words.length >= REPEAT_MIN_WORDS && repeated / words.length >= REPEAT_SHARE);
    })
    .join('\n\n')
    .trim();
}

/**
 * A `task_started` of a subagent the worker's /agents view lists and can show: an Agent tool subagent of any type,
 * forks included.
 */
export function isSubagentStart(
  message:
    | {
        type?: string;
        subtype?: string;
        task_type?: string;
        subagent_type?: string;
      }
    | null
    | undefined
): boolean {
  return (
    message?.type === 'system' &&
    message.subtype === 'task_started' &&
    (message.task_type === 'local_agent' || Boolean(message.subagent_type))
  );
}

/** The blank line between the blocks of one chat message. */
const BLOCK_JOIN = '\n\n';

/**
 * Chat messages of at most `max` characters for `blocks`, in order, as few as fit: blocks are joined while they fit, a
 * block longer than one message goes in parts (nothing is cut off).
 */
export function packBlocks(blocks: string[], max: number): string[] {
  const messages: string[] = [];
  let current = '';
  for (const block of blocks) {
    for (let start = 0; start < block.length; start += max) {
      const piece = block.slice(start, start + max);
      if (current && current.length + BLOCK_JOIN.length + piece.length > max) {
        messages.push(current);
        current = '';
      }
      current = current ? `${current}${BLOCK_JOIN}${piece}` : piece;
    }
  }
  if (current) messages.push(current);
  return messages;
}
