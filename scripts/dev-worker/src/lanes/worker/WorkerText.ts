/** Texts the worker shows about tool calls, durations and subagent messages (pure). */

const TOOL_DETAIL_MAX = 120;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

/** "Bash: npm test" for a tool call (the first line of its main argument). */
export function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const detail =
    input.command ??
    input.file_path ??
    input.pattern ??
    input.url ??
    input.description ??
    input.path ??
    '';
  const text = String(detail);
  return `${name}${text ? `: ${text.split('\n')[0].slice(0, TOOL_DETAIL_MAX)}` : ''}`;
}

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

/** The text and tool calls of a message's content. */
export function contentParts(content: unknown): { texts: string[]; steps: string[] } {
  const texts: string[] = [];
  const steps: string[] = [];
  for (const item of (Array.isArray(content) ? content : []) as ContentItem[]) {
    if (item.type === 'text' && item.text?.trim()) texts.push(item.text.trim());
    if (item.type === 'tool_use') steps.push(describeTool(item.name ?? '', item.input));
  }
  return { texts, steps };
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
