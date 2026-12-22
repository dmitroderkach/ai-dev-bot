import { describe, expect, it } from 'vitest';
import { percentText, shareText } from '../Percent';

describe('Percent', () => {
  it.each([
    [-3, '0%'],
    [0, '0%'],
    [41.6, '42%'],
    [100, '100%'],
    [100.4, '100%❗'],
    [102, '100%❗'],
    [undefined, '?'],
    [null, '?'],
    [Number.NaN, '?'],
  ])('percentText(%s) is %s', (percent, text) => {
    expect(percentText(percent)).toBe(text);
  });

  it.each([
    [0.12, '12%'],
    [1, '100%'],
    [1.02, '100%❗'],
    [undefined, '?'],
  ])('shareText(%s) is %s', (share, text) => {
    expect(shareText(share)).toBe(text);
  });
});
