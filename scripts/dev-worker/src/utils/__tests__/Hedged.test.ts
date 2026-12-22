import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hedged } from '../Hedged';

const AFTER_MS = 4000;
const HANGS_MS = 21_000;
const FAST_MS = 1000;

const answer = (value: string, ms: number) =>
  new Promise<string>((resolve) => setTimeout(() => resolve(value), ms));
const failure = (text: string, ms: number) =>
  new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error(text)), ms));

describe('hedged', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The result and when it came. */
  async function run(first: () => Promise<string>, slow: () => Promise<string>[]) {
    const failed = vi.fn(async () => 'after a failure');
    const started = Date.now();
    const slowCalls = vi.fn(slow);
    const result = hedged(first, { afterMs: AFTER_MS, slow: slowCalls, failed }).then(
      (value) => ({ value, ms: Date.now() - started }),
      (error: Error) => ({ error: error.message, ms: Date.now() - started })
    );
    await vi.runAllTimersAsync();
    return { ...(await result), slowCalls, failed };
  }

  it('a fast answer: no backup is started', async () => {
    const out = await run(
      () => answer('first', FAST_MS),
      () => [answer('backup', FAST_MS)]
    );
    expect(out).toMatchObject({ value: 'first', ms: FAST_MS });
    expect(out.slowCalls).not.toHaveBeenCalled();
    expect(out.failed).not.toHaveBeenCalled();
  });

  it('a hanging call: a backup answers without waiting for its timeout', async () => {
    const out = await run(
      () => failure('timed out', HANGS_MS),
      () => [failure('hangs too', HANGS_MS), answer('backup', FAST_MS)]
    );
    expect(out).toMatchObject({ value: 'backup', ms: AFTER_MS + FAST_MS });
  });

  it('a slow first call that still answers before its backups wins', async () => {
    const out = await run(
      () => answer('first', AFTER_MS + 1),
      () => [answer('backup', FAST_MS)]
    );
    expect(out).toMatchObject({ value: 'first', ms: AFTER_MS + 1 });
  });

  it('a call that fails early: the backup for failures at once', async () => {
    const out = await run(
      () => failure('refused', FAST_MS),
      () => []
    );
    expect(out).toMatchObject({ value: 'after a failure', ms: FAST_MS });
    expect(out.slowCalls).not.toHaveBeenCalled();
  });

  it('every call failed: the error of the last backup', async () => {
    const out = await run(
      () => failure('timed out', HANGS_MS),
      () => [failure('also', FAST_MS), failure('the last one', FAST_MS)]
    );
    expect(out).toMatchObject({ error: 'the last one' });
  });
});
