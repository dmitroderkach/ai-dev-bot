import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AwsClients } from '../../../clients/aws/AwsClients';
import { StateStore } from '../../../clients/aws/StateStore';
import { Config } from '../../../core/Config';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { MemoryS3 } from '../../../test-utils/MemoryS3';
import type { IncomingMessage } from '../../../types/chat';
import type { CancelOutcome, LimitContinuation } from '../../../types/limits';
import { scheduledKey } from '../../../utils/schedule/ScheduledRecords';
import { ScheduledTaskStore } from '../../schedule/ScheduledTaskStore';
import {
  continuationDue,
  isContinuationMessage,
  LimitContinuationStore,
  queueing,
} from '../LimitContinuationStore';

const MS_PER_SECOND = 1000;
const NOW = Date.parse('2026-12-07T10:00:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const TEXT_MARGIN_SECONDS = 60;
const TASK_ID = '20261207T100000-42';
const OTHER_TASK_ID = '20261207T100000-43';
const RECORD: LimitContinuation = {
  state: 'active',
  limitType: 'five_hour',
  resetsAt: NOW_SECONDS + 3600,
  continueAt: NOW_SECONDS + 3660,
  taskId: TASK_ID,
  steps: 2,
  createdAt: '2026-12-07T10:00:00.000Z',
  queue: [],
};
const MESSAGE: IncomingMessage = { text: 'and the docs', date: NOW_SECONDS, message_id: 9 };
const PRESS: IncomingMessage = { ...MESSAGE, callback: { data: 'x', message_id: 1 } };
const SCHEDULED_MESSAGE = { message_id: `scheduled-${TASK_ID}` as never };
const PUT = 'PutObjectCommand';

describe('LimitContinuationStore', () => {
  let bucket: MemoryS3;
  let store: LimitContinuationStore;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    bucket = new MemoryS3({
      [LIMIT_CONTINUATION.KEY]: JSON.stringify(RECORD),
      [scheduledKey(TASK_ID)]: JSON.stringify({ id: TASK_ID }),
    });
    const aws = mock<AwsClients>();
    aws.s3.mockReturnValue(bucket as never);
    container.bind(AwsClients).toInstance(aws);
    container.bind(Config).toInstance(new Config({ STATE_BUCKET: 'bucket' }));
    container.bind(StateStore).toSelf();
    container.bind(ScheduledTaskStore).toSelf();
    container.bind(LimitContinuationStore).toSelf();
    store = container.get(LimitContinuationStore);
  });

  afterEach(useRealTimers);

  const stored = (): LimitContinuation =>
    JSON.parse(String(bucket.read(LIMIT_CONTINUATION.KEY))) as LimitContinuation;

  /** The record a cancelling press found (fails the test for any other outcome). */
  const cancelledRecord = (result: CancelOutcome): LimitContinuation => {
    if (result.outcome !== 'cancelled') throw new Error(`not cancelled: ${result.outcome}`);
    return result.record;
  };

  it('read: the record; none or an unreadable one is null', async () => {
    expect(await store.read()).toEqual(RECORD);
    bucket.objects.delete(LIMIT_CONTINUATION.KEY);
    expect(await store.read()).toBeNull();
    await store.save({ ...RECORD, queue: 'broken' as never });
    expect(await store.read()).toBeNull();
  });

  it('enqueue: the message without a button press part, oldest first; none once the limit is over', async () => {
    await store.enqueue(MESSAGE);
    await store.enqueue(PRESS);
    expect(stored().queue).toEqual([MESSAGE, MESSAGE]);
    vi.setSystemTime(RECORD.resetsAt * MS_PER_SECOND);
    expect(await store.enqueue(MESSAGE)).toBeNull();
    expect(stored().queue).toHaveLength(2);
  });

  describe('cancel ("✖️ Don\'t continue")', () => {
    it('the active record cancelled, its queue dropped, its task id kept for the caller to remove', async () => {
      await store.enqueue(MESSAGE);

      const before = cancelledRecord(await store.cancel(RECORD.resetsAt));

      expect(before).toMatchObject({ queue: [MESSAGE], taskId: TASK_ID });
      expect(stored()).toMatchObject({ state: 'cancelled', queue: [], taskId: TASK_ID });
      // Nothing continues it any more
      expect(await store.enqueue(MESSAGE)).toBeNull();
      expect(await store.claim()).toBeNull();
      expect(await store.reserveTask(OTHER_TASK_ID, RECORD.continueAt)).toBeNull();
    });

    it('pressed again (or Telegram retries the press): already cancelled, nothing written', async () => {
      await store.cancel(RECORD.resetsAt);
      const after = bucket.objects.get(LIMIT_CONTINUATION.KEY)?.etag;

      expect(await store.cancel(RECORD.resetsAt)).toEqual({ outcome: 'already-cancelled' });
      expect(bucket.objects.get(LIMIT_CONTINUATION.KEY)?.etag).toBe(after);
    });

    it('two presses at once: one conditional write wins, the other reads again and finds it cancelled', async () => {
      const outcomes: string[] = [];
      // The second press runs entirely between the first one's read and its write
      bucket.before(PUT, LIMIT_CONTINUATION.KEY, async () => {
        outcomes.push((await store.cancel(RECORD.resetsAt)).outcome);
      });

      outcomes.push((await store.cancel(RECORD.resetsAt)).outcome);

      expect(outcomes).toEqual(['cancelled', 'already-cancelled']);
      expect(stored()).toMatchObject({ state: 'cancelled', queue: [] });
    });

    it('a message queued between the read and the write: the cancel reads again and drops it too (counted)', async () => {
      bucket.before(PUT, LIMIT_CONTINUATION.KEY, () => store.enqueue(MESSAGE));

      const before = cancelledRecord(await store.cancel(RECORD.resetsAt));

      expect(before.queue).toEqual([MESSAGE]);
      expect(stored().queue).toEqual([]);
    });

    it('the cancel between a message’s read and its write: the message is not queued (the limit line then)', async () => {
      bucket.before(PUT, LIMIT_CONTINUATION.KEY, () => store.cancel(RECORD.resetsAt));

      expect(await store.enqueue(MESSAGE)).toBeNull();
      expect(stored()).toMatchObject({ state: 'cancelled', queue: [] });
    });

    it('continued already: "continued", the record untouched; no record, or another limit’s button: "none"', async () => {
      await store.claim();
      expect(await store.cancel(RECORD.resetsAt)).toEqual({ outcome: 'continued' });
      expect(stored().state).toBe('done');

      await store.save(RECORD);
      expect(await store.cancel(RECORD.resetsAt - 1)).toEqual({ outcome: 'none' });
      expect(stored().state).toBe('active');

      bucket.objects.delete(LIMIT_CONTINUATION.KEY);
      expect(await store.cancel()).toEqual({ outcome: 'none' });
    });

    it('a button that names no limit cancels the current continuation', async () => {
      expect((await store.cancel()).outcome).toBe('cancelled');
    });
  });

  it('claim: done, with its queue; the scheduled task removed so it starts nothing again', async () => {
    await store.enqueue(MESSAGE);

    expect((await store.claim())?.queue).toEqual([MESSAGE]);
    expect(stored()).toMatchObject({ state: 'done', queue: [] });
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
    expect(await store.claim()).toBeNull();
  });

  it('reserveTask: the id of a stopping worker’s task set on an active record without one; else null, nothing written', async () => {
    const continueAt = RECORD.resetsAt + TEXT_MARGIN_SECONDS;
    await store.save({ ...RECORD, taskId: null });

    expect(await store.reserveTask(TASK_ID, continueAt)).toMatchObject({
      taskId: TASK_ID,
      continueAt,
    });
    expect(stored()).toMatchObject({ state: 'active', taskId: TASK_ID, continueAt });
    // It has one now; a cancelled one gets none
    expect(await store.reserveTask(OTHER_TASK_ID, continueAt)).toBeNull();
    await store.save({ ...RECORD, taskId: null, state: 'cancelled' });
    expect(await store.reserveTask(TASK_ID, continueAt)).toBeNull();
    expect(stored().taskId).toBeNull();
  });

  it('releaseTask: the reserved id cleared on the active record only (not another task’s, not a cancelled one’s)', async () => {
    await store.releaseTask(OTHER_TASK_ID);
    expect(stored().taskId).toBe(TASK_ID);
    await store.releaseTask(TASK_ID);
    expect(stored()).toMatchObject({ state: 'active', taskId: null });

    await store.save({ ...RECORD, state: 'cancelled' });
    await store.releaseTask(TASK_ID);
    expect(stored().taskId).toBe(TASK_ID);
  });

  it('removeTask: the scheduled task deleted; one already gone is fine', async () => {
    await store.removeTask(TASK_ID);
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
    await expect(store.removeTask(TASK_ID)).resolves.toBeUndefined();
  });

  it('queueing and continuationDue: by the state and the reset (with the margin of a text reset)', () => {
    expect(queueing(RECORD)).toBe(true);
    expect(continuationDue(RECORD)).toBe(false);
    const over = RECORD.resetsAt * MS_PER_SECOND;
    expect(queueing(RECORD, over)).toBe(false);
    expect(continuationDue(RECORD, over)).toBe(true);
    const approximate = { ...RECORD, approximate: true };
    expect(queueing(approximate, over)).toBe(true);
    expect(queueing(approximate, over + TEXT_MARGIN_SECONDS * MS_PER_SECOND)).toBe(false);
    expect(queueing({ ...RECORD, state: 'cancelled' })).toBe(false);
    expect(continuationDue({ ...RECORD, state: 'done' }, over)).toBe(false);
    expect(queueing(null)).toBe(false);
  });

  it("isContinuationMessage: dev-bot's id of the record's scheduled task only, also once cancelled", () => {
    expect(isContinuationMessage(RECORD, SCHEDULED_MESSAGE)).toBe(true);
    expect(isContinuationMessage({ ...RECORD, state: 'cancelled' }, SCHEDULED_MESSAGE)).toBe(true);
    expect(isContinuationMessage(RECORD, MESSAGE)).toBe(false);
    expect(isContinuationMessage({ ...RECORD, taskId: null }, SCHEDULED_MESSAGE)).toBe(false);
    expect(isContinuationMessage(null, SCHEDULED_MESSAGE)).toBe(false);
  });
});
