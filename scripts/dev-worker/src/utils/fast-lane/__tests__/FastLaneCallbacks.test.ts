import { describe, expect, it } from 'vitest';
import { CALLBACK_PREFIX } from '../../../constants/chat';
import { prefixCallbacks, stripCallbackPrefix } from '../FastLaneCallbacks';
import { CALLBACK_DATA_MAX } from '../../telegram/TelegramFormat';

describe('FastLaneCallbacks', () => {
  describe('callbacks', () => {
    it('prefix every button, strip back, refuse too long data', () => {
      const markup = {
        inline_keyboard: [
          [
            { text: 'A', callback_data: 'q:1:0.0' },
            { text: 'L', url: 'https://x' },
          ],
        ],
      };
      const prefixed = prefixCallbacks(markup);
      expect(prefixed.inline_keyboard[0][0].callback_data).toBe(`${CALLBACK_PREFIX}q:1:0.0`);
      expect(prefixed.inline_keyboard[0][1]).toEqual({ text: 'L', url: 'https://x' });
      expect(prefixCallbacks(undefined)).toBeUndefined();
      expect(stripCallbackPrefix(`${CALLBACK_PREFIX}q:1:0.0`)).toBe('q:1:0.0');
      expect(stripCallbackPrefix('q:1:0.0')).toBeNull();
      const tooLong = {
        inline_keyboard: [[{ text: 'X', callback_data: 'x'.repeat(CALLBACK_DATA_MAX - 1) }]],
      };
      expect(() => prefixCallbacks(tooLong)).toThrow(/too long/);
    });
  });
});
