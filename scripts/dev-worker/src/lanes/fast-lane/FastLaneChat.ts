import { injectable } from '../../di/decorators';
import { Chat } from '../../services/Chat';
import type { InlineKeyboard } from '../../types/telegram';
import { prefixCallbacks } from '../../utils/FastLaneCallbacks';

/** The chat with every button the fast lane sends prefixed (`f|`): dev-bot routes their presses back here. */
@injectable()
export class FastLaneChat extends Chat {
  protected override keyboard(markup: InlineKeyboard | undefined): InlineKeyboard | undefined {
    return prefixCallbacks(markup);
  }
}
