import { randomUUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { injectable } from '../../../di/decorators';

/**
 * The session's input stream (streaming input of the Agent SDK): the owner's messages and the worker's notes, read by
 * Claude Code as they come. `priority: 'next'` is read at the turn's next step without cutting off what the model is
 * writing now. Every message has a uuid: the result of the turn that read it names it (answeredMessages).
 */
@injectable()
export class ClaudeInput {
  private readonly queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  /** The session that reads now: an ended one must not take a message sent before the next one starts. */
  private reader = 0;

  /** The messages for the SDK's `prompt` (until the session ends: `detach`). */
  public async *messages(): AsyncGenerator<SDKUserMessage> {
    const reader = ++this.reader;
    while (reader === this.reader) {
      if (this.queue.length) {
        yield this.queue.shift() as SDKUserMessage;
        continue;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
      if (reader === this.reader) this.wake = null;
    }
  }

  /** The session ended: what is sent from now on waits for the next one's `messages`. */
  public detach(): void {
    this.reader++;
    this.wake?.();
    this.wake = null;
  }

  /** The uuids of the messages no session has read yet. */
  public unread(): string[] {
    return this.queue.map((message) => String(message.uuid));
  }

  /** A user message for Claude; returns its uuid. */
  public send(text: string, priority?: 'next'): string {
    const uuid = randomUUID();
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      uuid,
      ...(priority ? { priority } : {}),
    } as SDKUserMessage);
    this.wake?.();
    return uuid;
  }
}
