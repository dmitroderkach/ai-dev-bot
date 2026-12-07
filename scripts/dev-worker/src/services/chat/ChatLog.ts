import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { BestEffort } from '../../core/BestEffort';
import { appendChatLog, chatLogEntry } from '../../utils/state/ChatLogEntries';

/** The conversation both lanes write (state/chat-log.jsonl). */
export const CHAT_LOG_KEY = 'state/chat-log.jsonl';

/**
 * The shared chat log: one line per message of the owner, the worker or the fast lane, a conditional write (both lanes
 * write it). A failed line is best effort (logged and counted): the conversation itself is in the chat.
 */
@injectable()
export class ChatLog {
  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(BestEffort) private readonly bestEffort: BestEffort
  ) {}

  public async append(
    role: string,
    text: string,
    options: { kind?: string; lane?: string } = {}
  ): Promise<void> {
    if (!text) return;
    await this.bestEffort.run(
      { reason: 'chat log line', service: 'S3', operation: 'updateObject' },
      () =>
        this.store.update(CHAT_LOG_KEY, (content) =>
          appendChatLog(content, chatLogEntry(role, text, options))
        )
    );
  }
}
