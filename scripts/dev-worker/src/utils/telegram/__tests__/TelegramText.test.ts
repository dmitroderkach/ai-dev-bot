import { describe, expect, it } from 'vitest';
import { TELEGRAM } from '../../../constants/telegram';
import { htmlToText, splitMessage } from '../TelegramText';

const LIMIT = 10;

describe('splitMessage', () => {
  it('keeps a short text in one part', () => {
    expect(splitMessage('  hello  ')).toEqual(['hello']);
  });

  it('cuts at a line break before the limit', () => {
    expect(splitMessage('one two\nthree four', LIMIT)).toEqual(['one two', 'three four']);
  });

  it('cuts hard when a line is longer than the limit', () => {
    expect(splitMessage('x'.repeat(LIMIT * 2 + 1), LIMIT)).toEqual([
      'x'.repeat(LIMIT),
      'x'.repeat(LIMIT),
      'x',
    ]);
  });

  it('splits at Telegram limit by default', () => {
    const parts = splitMessage('y'.repeat(TELEGRAM.MAX_LENGTH + 1));
    expect(parts.map((part) => part.length)).toEqual([TELEGRAM.MAX_LENGTH, 1]);
  });
});

describe('htmlToText', () => {
  it('drops tags and unescapes entities', () => {
    expect(htmlToText('<b>a &lt;b&gt;</b> &amp; c')).toBe('a <b> & c');
  });
});
