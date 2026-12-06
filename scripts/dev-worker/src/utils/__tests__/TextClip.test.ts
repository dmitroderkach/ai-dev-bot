import { describe, expect, it } from 'vitest';
import { cutText, wellFormed } from '../TextClip';

describe('TextClip', () => {
  it('never cuts an emoji in half', () => {
    // '🚀' is two UTF-16 units: a cut at 3 would keep its first half
    expect(cutText('ab🚀cd', 3)).toBe('ab');
    expect(cutText('ab🚀cd', 4)).toBe('ab🚀');
  });

  it('leaves short text and whole characters alone', () => {
    expect(cutText('Привіт 👋', 50)).toBe('Привіт 👋');
    expect(cutText('abcdef', 3)).toBe('abc');
  });

  it('drops lone surrogates (half a character cut elsewhere)', () => {
    expect(wellFormed('ok \uD83D end')).toBe('ok  end');
    expect(wellFormed('\uDE80 tail')).toBe(' tail');
    expect(wellFormed('🚀 kept')).toBe('🚀 kept');
  });

  it('a JSON body of the result is valid UTF-8 for Telegram', () => {
    const body = JSON.stringify({ text: cutText('x'.repeat(9) + '🚀🚀', 10) });
    expect(body).not.toMatch(/\\ud8[0-9a-f]{2}/i);
    expect(Buffer.from(body, 'utf8').toString('utf8')).toBe(body);
  });
});
