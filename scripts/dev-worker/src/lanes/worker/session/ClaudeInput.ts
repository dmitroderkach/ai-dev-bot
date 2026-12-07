import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { injectable } from '../../../di/decorators';

/**
 * The session's input stream (streaming input of the Agent SDK): the owner's messages and the worker's notes, read by
 * Claude Code as they come. `priority: 'next'` is read at the turn's next step without cutting off what the model is
 * writing now.
 */
@injectable()
export class ClaudeInput {
  private readonly queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;

  /** The messages for the SDK's `prompt` (never ends). */
  public async *messages(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift() as SDKUserMessage;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }

  /** A user message for Claude. */
  public send(text: string, priority?: 'next'): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      ...(priority ? { priority } : {}),
    } as SDKUserMessage);
    this.wake?.();
  }
}
