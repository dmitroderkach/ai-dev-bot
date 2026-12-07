/** The callback prefix of the fast lane's buttons (docs/DEV_WORKER.md "Fast lane"): added to what it sends, stripped from presses. */
import { CALLBACK_PREFIX } from '../../constants/chat';
import type { InlineKeyboard } from '../../types/telegram';
import { CALLBACK_DATA_MAX } from '../telegram/TelegramFormat';

/**
 * A reply_markup with every callback_data prefixed (buttons the fast lane sends); unchanged when there is none. A button
 * already prefixed (one either lane sends for the fast lane, e.g. "✖️ Don't continue") keeps its one prefix.
 */
export function prefixCallbacks<T extends InlineKeyboard | undefined>(replyMarkup: T): T {
  if (!replyMarkup?.inline_keyboard) return replyMarkup;
  return {
    ...replyMarkup,
    inline_keyboard: replyMarkup.inline_keyboard.map((row) =>
      row.map((button) => {
        if (typeof button.callback_data !== 'string') return button;
        if (button.callback_data.startsWith(CALLBACK_PREFIX)) return button;
        const data = `${CALLBACK_PREFIX}${button.callback_data}`;
        if (Buffer.byteLength(data) > CALLBACK_DATA_MAX) {
          throw new Error(`callback data too long with the fast lane prefix: ${data}`);
        }
        return { ...button, callback_data: data };
      })
    ),
  };
}

/**
 * The callback_data without the fast lane prefix (null when it is not the fast lane's). A prefix repeated (a line sent
 * before prefixCallbacks kept one prefix: `f|f|lc:<reset>`) goes as well.
 */
export function stripCallbackPrefix(data: unknown): string | null {
  let value = String(data ?? '');
  if (!value.startsWith(CALLBACK_PREFIX)) return null;
  while (value.startsWith(CALLBACK_PREFIX)) value = value.slice(CALLBACK_PREFIX.length);
  return value;
}
