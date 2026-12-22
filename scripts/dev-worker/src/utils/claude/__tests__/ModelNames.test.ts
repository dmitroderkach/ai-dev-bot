import { describe, expect, it } from 'vitest';
import { runningModelId, shortModelName } from '../ModelNames';

describe('ModelNames', () => {
  it.each([
    ['claude-opus-5-6', 'opus 5.6'],
    ['claude-opus-5-6[1m]', 'opus 5.6'],
    ['claude-opus-5', 'opus 5'],
    ['claude-haiku-4-5-20251001', 'haiku 4.5'],
    ['opus', 'opus'],
    ['some-gateway-model', 'some-gateway-model'],
  ])('%s: %s', (id, short) => {
    expect(shortModelName(id)).toBe(short);
  });

  it('the running id only for the same setting and the same image', () => {
    const running = { set: 'opus', id: 'claude-opus-5-6', version: 'v2' };
    expect(runningModelId(running, 'opus', 'v2')).toBe('claude-opus-5-6');
    expect(runningModelId(running, 'sonnet', 'v2')).toBeNull();
    expect(runningModelId(running, 'opus', 'v3')).toBeNull();
    expect(runningModelId(undefined, 'opus', 'v2')).toBeNull();
  });
});
