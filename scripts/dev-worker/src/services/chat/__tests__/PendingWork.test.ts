import { beforeEach, describe, expect, it } from 'vitest';
import { PendingWork } from '../PendingWork';
import { createTestContainer } from '../../../test-utils';

const SHORT_WAIT_MS = 20;

describe('PendingWork', () => {
  let work: PendingWork;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(PendingWork).toSelf();
    work = container.get(PendingWork);
  });

  it('is busy while a voice reply is made, settled after; errors stay with the caller', async () => {
    expect(work.busy()).toBe(false);
    let finish: () => void = () => undefined;
    const tracked = work.track(() => new Promise<void>((resolve) => (finish = resolve)));
    expect(work.busy()).toBe(true);
    expect(await work.settle(SHORT_WAIT_MS)).toBe(false);
    finish();
    await tracked;
    expect(work.busy()).toBe(false);
    expect(await work.settle(SHORT_WAIT_MS)).toBe(true);
    await expect(
      work.track(async () => {
        throw new Error('tts down');
      })
    ).rejects.toThrow('tts down');
    expect(work.busy()).toBe(false);
  });
});
