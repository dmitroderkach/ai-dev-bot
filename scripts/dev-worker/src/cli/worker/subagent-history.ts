/**
 * A subagent's conversation for the worker's /agents view, read with Claude's rights (the worker runs it as Claude's
 * user: Claude Code writes subagent transcripts with mode 0600, which the worker's own user cannot read).
 * Usage: node subagent-history.js <session id> <agent id> <project dir>; prints [{ type, id, at, content }] as JSON:
 * `id`: the API message's (the stream names it too), `at`: when it was written (ISO), each only if the SDK gives it.
 */
import { getSubagentMessages } from '@anthropic-ai/claude-agent-sdk';

/** What the SDK returns beyond its type: `message` as the API has it, the transcript entry's `timestamp`. */
interface TranscriptMessage {
  type: string;
  message?: { id?: string; content?: unknown } | null;
  timestamp?: string;
}

const [sessionId, agentId, dir] = process.argv.slice(2);
const messages = await getSubagentMessages(sessionId ?? '', agentId ?? '', { dir });
process.stdout.write(
  JSON.stringify(
    (messages as TranscriptMessage[]).map(({ type, message, timestamp }) => ({
      type,
      id: message?.id,
      at: timestamp,
      content: message?.content ?? null,
    }))
  )
);
