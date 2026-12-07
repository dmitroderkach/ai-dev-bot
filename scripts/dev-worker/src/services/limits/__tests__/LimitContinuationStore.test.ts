import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AwsClients } from '../../../clients/aws/AwsClients';
import { StateStore } from '../../../clients/aws/StateStore';
import { Config } from '../../../core/Config';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { MemoryS3 } from '../../../test-utils/MemoryS3';
import type { IncomingMessage } from '../../../types/chat';
import type { LimitContinuation } from '../../../types/limits';
import { scheduledKey } from '../../../utils/schedule/ScheduledRecords';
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
    container.bind(LimitContinuationStore).toSelf();
    store = container.get(LimitContinuationStore);
  });

  afterEach(useRealTimers);

  const stored = (): LimitContinuation =>
    JSON.parse(String(bucket.read(LIMIT_CONTINUATION.KEY))) as LimitContinuation;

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

  it('cancel: the queue dropped, the scheduled task removed, the record as it was; a second one is null', async () => {
    await store.enqueue(MESSAGE);

    const before = await store.cancel();

    expect(before?.queue).toEqual([MESSAGE]);
    expect(stored()).toMatchObject({ state: 'cancelled', queue: [] });
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
    expect(await store.cancel()).toBeNull();
    expect(await store.enqueue(MESSAGE)).toBeNull();
    expect(await store.claim()).toBeNull();
  });

  it('claim: done, with its queue; the scheduled task removed so it starts nothing again', async () => {
    await store.enqueue(MESSAGE);

    expect((await store.claim())?.queue).toEqual([MESSAGE]);
    expect(stored()).toMatchObject({ state: 'done', queue: [] });
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
    expect(await store.claim()).toBeNull();
  });

  it('attachTask: the task of a stopping worker set on an active record without one; else null, nothing written', async () => {
    const continueAt = RECORD.resetsAt + TEXT_MARGIN_SECONDS;
    await store.save({ ...RECORD, taskId: null });

    expect(await store.attachTask(TASK_ID, continueAt)).toMatchObject({
      taskId: TASK_ID,
      continueAt,
    });
    expect(stored()).toMatchObject({ state: 'active', taskId: TASK_ID, continueAt });
    // It has one now; a cancelled one gets none
    expect(await store.attachTask('other', continueAt)).toBeNull();
    await store.save({ ...RECORD, taskId: null, state: 'cancelled' });
    expect(await store.attachTask(TASK_ID, continueAt)).toBeNull();
    expect(stored().taskId).toBeNull();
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

  it("isContinuationMessage: dev-bot's id of the record's scheduled task only", () => {
    expect(isContinuationMessage(RECORD, SCHEDULED_MESSAGE)).toBe(true);
    expect(isContinuationMessage(RECORD, MESSAGE)).toBe(false);
    expect(isContinuationMessage({ ...RECORD, taskId: null }, SCHEDULED_MESSAGE)).toBe(false);
    expect(isContinuationMessage(null, SCHEDULED_MESSAGE)).toBe(false);
  });
});
