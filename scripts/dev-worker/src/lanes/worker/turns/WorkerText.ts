/** Texts the worker shows about durations and subagent messages, and the parts of a message's content (pure). */
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

/** "1h05m" / "3m12s" / "40s" from a time in ms until another one (now by default). */
export function elapsedText(since: number, until = Date.now()): string {
  const seconds = Math.max(0, Math.round((until - since) / MS_PER_SECOND));
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes >= MINUTES_PER_HOUR)
    return `${Math.floor(minutes / MINUTES_PER_HOUR)}h${String(minutes % MINUTES_PER_HOUR).padStart(2, '0')}m`;
  return minutes
    ? `${minutes}m${String(seconds % SECONDS_PER_MINUTE).padStart(2, '0')}s`
    : `${seconds}s`;
}

/** A content block of an SDK message. */
export interface ContentItem {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  id?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

/** The texts, the tool calls and the tool results of a message's content. */
export interface ContentParts {
  texts: string[];
  calls: ContentItem[];
  results: ContentItem[];
}

export function contentParts(content: unknown): ContentParts {
  const items = (Array.isArray(content) ? content : []) as ContentItem[];
  return {
    texts: items.flatMap((item) => (item.type === 'text' && item.text?.trim()) || []),
    calls: items.filter((item) => item.type === 'tool_use'),
    results: items.filter((item) => item.type === 'tool_result'),
  };
}

/** The text of a user message (a subagent's brief): a string, or its text blocks. */
export function briefOf(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  return ((Array.isArray(content) ? content : []) as ContentItem[])
    .filter((item) => item.type === 'text' && item.text?.trim())
    .map((item) => (item.text as string).trim())
    .join('\n\n');
}

/** An error as text for the chat, clipped. */
export function errorText(error: unknown, max: number): string {
  return String((error as Error)?.message ?? error).slice(0, max);
}
