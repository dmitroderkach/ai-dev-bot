/**
 * The chat log (`state/chat-log.jsonl`), the pure part: one entry per line, appended with the newest kept, parsed, and
 * the lane each entry belongs to. The reads and writes are services/chat/ChatLog.ts.
 */
import type { ChatLogEntry } from '../../types/progress';
import { clipText } from '../telegram/TextClip';

/** Most characters kept of a chat log text, and the most lines kept. */
export const CHAT_LOG_TEXT_MAX = 2000;
export const CHAT_LOG_LINES_MAX = 200;

/**
 * A chat log line (`state/chat-log.jsonl`): who (`owner` / `worker` / `fast-lane`), when, the kind of the owner's
 * message (text / voice), the lane that took an owner's message (`fast-lane`; none: the worker), the text clipped.
 */
export function chatLogEntry(
  role: string,
  text: string,
  { kind, lane, now = new Date() }: { kind?: string; lane?: string; now?: Date } = {}
): ChatLogEntry {
  return {
    at: now.toISOString(),
    role,
    ...(kind ? { kind } : {}),
    ...(lane ? { lane } : {}),
    text: clipText(text, CHAT_LOG_TEXT_MAX),
  };
}

/** The chat log's lines with `entry` appended, keeping the newest `max` (unparsable lines dropped). */
export function appendChatLog(
  content: string | null | undefined,
  entry: ChatLogEntry,
  max: number = CHAT_LOG_LINES_MAX
): string {
  const lines = String(content ?? '')
    .split('\n')
    .filter((line) => {
      if (!line.trim()) return false;
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    });
  lines.push(JSON.stringify(entry));
  return `${lines.slice(-max).join('\n')}\n`;
}

/** The lane a chat log entry belongs to: `worker` or `fast-lane` (owner messages carry `lane`; none: the worker's). */
export function entryLane(entry: ChatLogEntry | null | undefined): 'worker' | 'fast-lane' {
  if (entry?.role === 'fast-lane') return 'fast-lane';
  if (entry?.role === 'owner') return entry.lane === 'fast-lane' ? 'fast-lane' : 'worker';
  return 'worker';
}

/** The parsed chat log entries (unparsable lines dropped). */
export function chatLogEntries(content: string | null | undefined): ChatLogEntry[] {
  const entries: ChatLogEntry[] = [];
  for (const line of String(content ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as ChatLogEntry;
      if (entry && typeof entry.at === 'string') entries.push(entry);
    } catch {
      // a broken line is skipped
      continue;
    }
  }
  return entries;
}

/** The time of the newest entry `role` wrote (ISO), or null: where a lane's cursor starts. */
export function lastEntryAt(content: string | null | undefined, role: string): string | null {
  const entries = chatLogEntries(content).filter((entry) => entry.role === role);
  return entries.length ? entries[entries.length - 1].at : null;
}
