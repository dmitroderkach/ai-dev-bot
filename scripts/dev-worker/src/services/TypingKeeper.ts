import { inject, injectable } from '../di/decorators';
import { BestEffort } from '../core/BestEffort';
import { Chat } from './Chat';
import { Interactions } from './Interactions';

/** Telegram shows a chat action for about 5 s: it is sent again this often while the lane works. */
export const TYPING_INTERVAL_MS = 4000;

/**
 * "typing…" in the chat for as long as the lane works on the owner's message (from its receipt to the answer): `start`
 * sends it at once and every TYPING_INTERVAL_MS while nothing waits for the owner's button, `stop` ends it; both
 * idempotent, so several queued messages share one timer. A failed indicator is best effort (logged and counted).
 */
@injectable()
export class TypingKeeper {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(BestEffort) private readonly bestEffort: BestEffort
  ) {}

  public start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), TYPING_INTERVAL_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  public running(): boolean {
    return Boolean(this.timer);
  }

  private tick(): void {
    if (this.interactions.waitingForOwner()) return;
    void this.bestEffort.run(
      { reason: 'typing indicator', service: 'Telegram', operation: 'sendChatAction' },
      () => this.chat.call('sendChatAction', { action: 'typing' })
    );
  }
}
