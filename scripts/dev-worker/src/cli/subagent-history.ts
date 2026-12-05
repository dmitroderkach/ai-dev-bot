/**
 * A subagent's conversation for the worker's /agents view, read with Claude's rights (the worker runs it as Claude's
 * user: Claude Code writes subagent transcripts with mode 0600, which the worker's own user cannot read).
 * Usage: node subagent-history.js <session id> <agent id> <project dir>; prints [{ type, content }] as JSON.
 */
import { getSubagentMessages } from '@anthropic-ai/claude-agent-sdk';

const [sessionId, agentId, dir] = process.argv.slice(2);
const messages = await getSubagentMessages(sessionId ?? '', agentId ?? '', { dir });
process.stdout.write(
  JSON.stringify(
    messages.map((m) => ({
      type: m.type,
      content: (m as { message?: { content?: unknown } }).message?.content ?? null,
    }))
  )
);
