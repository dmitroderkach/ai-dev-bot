/** Inline keyboard layout shared by the keyboards: rows of buttons and labels that fit a button. */
import { BUTTON_TEXT_MAX } from '../../constants/chat';

/** `items` in rows of `size` (the last one shorter): a keyboard laid out whatever the number of buttons. */
export function inRows<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}

/** Telegram limits button text to 64 characters; keep labels short on a phone anyway. */
export const buttonText = (text: string): string =>
  text.length > BUTTON_TEXT_MAX ? `${text.slice(0, BUTTON_TEXT_MAX - 1)}…` : text;
