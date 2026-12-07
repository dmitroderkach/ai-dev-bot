import { createHash } from 'node:crypto';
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
import { ClaudeTokenIdentity } from '../ClaudeTokenIdentity';
import {
  continuationDue,
  continuationLane,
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
/** This lane's Claude token, and the start of its SHA-256 a record keeps; another token's. */
const TOKEN = 'sk-ant-oat01-current-token';
const TOKEN_HASH = createHash('sha256')
  .update(TOKEN)
  .digest('hex')
  .slice(0, LIMIT_CONTINUATION.TOKEN_HASH_CHARS);
const OTHER_TOKEN_HASH = '0123456789abcdef';
/** A message an earlier limit's continuation kept. */
const PRESS_FREE_EARLIER: IncomingMessage = { text: 'the earlier one', date: NOW_SECONDS - 60 };
const SCHEDULED_PREFIX = 'state/scheduled/';

describe('LimitContinuationStore', () => {
  let bucket: MemoryS3;
  let store: LimitContinuationStore;
  let token: ClaudeTokenIdentity;
  let save: (record: LimitContinuation) => Promise<unknown>;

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
    container.bind(ClaudeTokenIdentity).toSelf();
    container.bind(LimitContinuationStore).toSelf();
    store = container.get(LimitContinuationStore);
    token = container.get(ClaudeTokenIdentity);
    token.set(TOKEN);
    const state = container.get<StateStore>(StateStore);
    save = (record) => state.putJson(LIMIT_CONTINUATION.KEY, record);
  });

  afterEach(useRealTimers);

  const stored = (): LimitContinuation =>
    JSON.parse(String(bucket.read(LIMIT_CONTINUATION.KEY))) as LimitContinuation;

  /** A refused owner message's continuation (no task interrupted), as a lane begins it. */
  const refusedMessages = (queue: IncomingMessage[]): LimitContinuation => ({
    ...RECORD,
    taskId: null,
    steps: 0,
    queueOnly: true,
    queue,
  });

  describe('endLimit (the simulated limit turned off)', () => {
    it("the worker's continuation: the limit over now, its scheduled task removed (the running worker continues it)", async () => {
      await save({ ...RECORD, approximate: true });

      await store.endLimit(NOW);

      const ended = stored();
      expect(ended).toMatchObject({
        state: 'active',
        resetsAt: NOW_SECONDS - 1,
        continueAt: NOW_SECONDS,
        taskId: null,
      });
      expect(ended.approximate).toBeUndefined();
      expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
      expect(continuationDue(ended, NOW)).toBe(true);
    });

    it("the fast lane's continuation: its task kept and made due now (dev-bot sends it to the fast lane)", async () => {
      await save({ ...RECORD, lane: 'fast-lane', queueOnly: true });

      await store.endLimit(NOW);

      expect(stored()).toMatchObject({ resetsAt: NOW_SECONDS - 1, taskId: TASK_ID });
      expect(JSON.parse(String(bucket.read(scheduledKey(TASK_ID))))).toEqual({
        id: TASK_ID,
        dueAt: '2026-12-07T10:00:00Z',
      });
    });

    it('a record already done, or with its limit over: left as it is', async () => {
      for (const record of [
        { ...RECORD, state: 'done' as const },
        { ...RECORD, resetsAt: NOW_SECONDS - TEXT_MARGIN_SECONDS },
      ]) {
        await save(record);
        const before = bucket.read(LIMIT_CONTINUATION.KEY);
        await store.endLimit(NOW);
        expect(bucket.read(LIMIT_CONTINUATION.KEY)).toBe(before);
      }
      expect(bucket.read(scheduledKey(TASK_ID))).not.toBeNull();
    });
  });

  describe('begin', () => {
    it("no record: the candidate written with this lane's token hash, never the token", async () => {
      bucket.objects.delete(LIMIT_CONTINUATION.KEY);

      const result = await store.begin(refusedMessages([PRESS]));

      expect(result).toMatchObject({ outcome: 'started', record: { queue: [MESSAGE] } });
      expect(stored()).toMatchObject({ queueOnly: true, queue: [MESSAGE], tokenHash: TOKEN_HASH });
      expect(String(bucket.read(LIMIT_CONTINUATION.KEY))).not.toContain(TOKEN);
    });

    it('one active: refused messages join its queue (its task kept); the queue full: "full", nothing written', async () => {
      await store.enqueue(MESSAGE);

      expect(await store.begin(refusedMessages([MESSAGE]))).toMatchObject({ outcome: 'queued' });
      expect(stored()).toMatchObject({ taskId: TASK_ID, queue: [MESSAGE, MESSAGE] });

      await save({ ...RECORD, queue: Array(LIMIT_CONTINUATION.QUEUE_MAX).fill(MESSAGE) });
      expect(await store.begin(refusedMessages([MESSAGE]))).toEqual({ outcome: 'full' });
    });

    it("the worker's refused task joins the active one the owner's messages began: queue and task kept", async () => {
      await save(refusedMessages([MESSAGE]));

      const result = await store.begin({ ...RECORD, taskId: null, steps: 3 });

      // Not a new episode: no second "✖️ Don't continue"
      expect(result.outcome).toBe('joined');
      expect(stored()).toMatchObject({ steps: 3, queue: [MESSAGE] });
      expect(stored().queueOnly).toBeUndefined();
    });

    it("whose it is: the fast lane's queue becomes the worker's when the worker's work joins; a message keeps the owner lane", async () => {
      await save({ ...refusedMessages([MESSAGE]), lane: 'fast-lane' });

      await store.begin({ ...refusedMessages([PRESS_FREE_EARLIER]), lane: 'worker' });
      expect(stored()).toMatchObject({ lane: 'fast-lane', queue: [MESSAGE, PRESS_FREE_EARLIER] });

      expect(
        (await store.begin({ ...RECORD, taskId: null, steps: 2, lane: 'worker' })).outcome
      ).toBe('joined');
      expect(stored()).toMatchObject({ lane: 'worker', steps: 2 });
      expect(continuationLane(stored())).toBe('worker');
      expect(continuationLane({ ...RECORD })).toBe('worker');
    });

    it("Claude's own turns refused one after another (background notifications): each one's notifications kept", async () => {
      await save({ ...RECORD, prompt: '[Background task a completed]' });

      await store.begin({ ...RECORD, taskId: null, prompt: '[Background task b failed]' });

      expect(stored().prompt).toBe('[Background task a completed]\n[Background task b failed]');
    });

    it('"✖️ Don\'t continue" pressed for the limit: nothing begins; once that limit is over a new one does', async () => {
      await store.cancel(RECORD.resetsAt);

      expect(await store.begin(refusedMessages([MESSAGE]))).toEqual({ outcome: 'cancelled' });
      expect(stored().state).toBe('cancelled');

      vi.setSystemTime(RECORD.resetsAt * MS_PER_SECOND);
      const later = { ...refusedMessages([MESSAGE]), resetsAt: RECORD.resetsAt + 3600 };
      expect((await store.begin(later)).outcome).toBe('started');
      expect(stored()).toMatchObject({ state: 'active', resetsAt: later.resetsAt });
    });

    it('an earlier limit’s active continuation that never ran: it waits for the new limit, its messages first', async () => {
      await save({ ...RECORD, queue: [PRESS_FREE_EARLIER] });
      vi.setSystemTime(RECORD.resetsAt * MS_PER_SECOND);
      const later = { ...refusedMessages([MESSAGE]), resetsAt: RECORD.resetsAt + 3600 };

      expect((await store.begin(later)).outcome).toBe('started');

      expect(stored()).toMatchObject({
        resetsAt: later.resetsAt,
        steps: RECORD.steps,
        taskId: null,
        queue: [PRESS_FREE_EARLIER, MESSAGE],
      });
      // The earlier one had interrupted a task: so does this one
      expect(stored().queueOnly).toBeUndefined();
    });
  });

  describe('scheduleTask', () => {
    const TASK = { continueAt: RECORD.continueAt, text: 'continue', timeZone: 'Europe/Warsaw' };

    it('the id recorded first, then the task written at its time; none when the record has one already', async () => {
      await save({ ...RECORD, taskId: null });

      const id = await store.scheduleTask(TASK);

      expect(id).toBeTruthy();
      expect(stored().taskId).toBe(id);
      expect(JSON.parse(String(bucket.read(scheduledKey(String(id)))))).toMatchObject({
        text: 'continue',
        dueAt: new Date(RECORD.continueAt * MS_PER_SECOND).toISOString().replace('.000', ''),
      });
      expect(await store.scheduleTask(TASK)).toBeNull();
    });

    it('cancelled while the task was written: the task removed again, null', async () => {
      await save({ ...RECORD, taskId: null });
      bucket.before(PUT, SCHEDULED_PREFIX, () => store.cancel(RECORD.resetsAt));

      expect(await store.scheduleTask(TASK)).toBeNull();

      expect(stored().state).toBe('cancelled');
      expect([...bucket.objects.keys()].filter((key) => key.startsWith(SCHEDULED_PREFIX))).toEqual([
        scheduledKey(TASK_ID),
      ]);
    });
  });

  it('dueTaskId: the scheduled task’s id, or a new one recorded (no task written); none once claimed', async () => {
    expect(await store.dueTaskId()).toBe(TASK_ID);

    await save({ ...RECORD, taskId: null });
    const id = await store.dueTaskId();
    expect(id).toBeTruthy();
    expect(stored().taskId).toBe(id);
    expect(bucket.read(scheduledKey(String(id)))).toBeNull();

    await store.claim();
    expect(await store.dueTaskId()).toBeNull();
  });

  describe("the Claude token (the limit is the token's)", () => {
    it('the same token: the limit lasts', async () => {
      await save({ ...RECORD, tokenHash: TOKEN_HASH });
      expect(queueing(await store.read())).toBe(true);
    });

    it('another token: the limit is over here (the queue goes now); the button of that limit no longer matches', async () => {
      await save({ ...RECORD, approximate: true, tokenHash: OTHER_TOKEN_HASH, queue: [MESSAGE] });

      const record = await store.read();

      expect(queueing(record)).toBe(false);
      expect(continuationDue(record)).toBe(true);
      expect(record).toMatchObject({ resetsAt: NOW_SECONDS - 1, continueAt: NOW_SECONDS });
      expect(record?.approximate).toBeUndefined();
      expect(store.otherToken(record)).toBe(true);
      // Queued now, as a due continuation takes it
      expect((await store.enqueue(MESSAGE))?.queue).toEqual([MESSAGE, MESSAGE]);
    });

    it('a record without a hash (an older version wrote it) or a lane without a token: the current token’s', async () => {
      expect(queueing(await store.read())).toBe(true);
      await save({ ...RECORD, tokenHash: OTHER_TOKEN_HASH });
      token.set('');
      expect(queueing(await store.read())).toBe(true);
    });
  });

  /** The record a cancelling press found (fails the test for any other outcome). */
  const cancelledRecord = (result: CancelOutcome): LimitContinuation => {
    if (result.outcome !== 'cancelled') throw new Error(`not cancelled: ${result.outcome}`);
    return result.record;
  };

  it('read: the record; none or an unreadable one is null', async () => {
    expect(await store.read()).toEqual(RECORD);
    bucket.objects.delete(LIMIT_CONTINUATION.KEY);
    expect(await store.read()).toBeNull();
    await save({ ...RECORD, queue: 'broken' as never });
    expect(await store.read()).toBeNull();
  });

  it('enqueue: the message without a button press part, oldest first; after the reset too (it goes with the rest), none once claimed', async () => {
    await store.enqueue(MESSAGE);
    await store.enqueue(PRESS);
    expect(stored().queue).toEqual([MESSAGE, MESSAGE]);
    vi.setSystemTime(RECORD.resetsAt * MS_PER_SECOND);
    expect((await store.enqueue(MESSAGE))?.queue).toHaveLength(3);
    await store.claim();
    expect(await store.enqueue(MESSAGE)).toBeNull();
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

      await save(RECORD);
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
    await save({ ...RECORD, taskId: null });

    expect(await store.reserveTask(TASK_ID, continueAt)).toMatchObject({
      taskId: TASK_ID,
      continueAt,
    });
    expect(stored()).toMatchObject({ state: 'active', taskId: TASK_ID, continueAt });
    // It has one now; a cancelled one gets none
    expect(await store.reserveTask(OTHER_TASK_ID, continueAt)).toBeNull();
    await save({ ...RECORD, taskId: null, state: 'cancelled' });
    expect(await store.reserveTask(TASK_ID, continueAt)).toBeNull();
    expect(stored().taskId).toBeNull();
  });

  it('releaseTask: the reserved id cleared on the active record only (not another task’s, not a cancelled one’s)', async () => {
    await store.releaseTask(OTHER_TASK_ID);
    expect(stored().taskId).toBe(TASK_ID);
    await store.releaseTask(TASK_ID);
    expect(stored()).toMatchObject({ state: 'active', taskId: null });

    await save({ ...RECORD, state: 'cancelled' });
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
