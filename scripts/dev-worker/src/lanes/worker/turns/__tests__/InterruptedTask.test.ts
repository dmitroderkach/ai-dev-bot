import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMIT_CONTINUATION } from '../../../../constants/limits';
import { Translator } from '../../../../i18n/Translator';
import { LimitContinuationStore } from '../../../../services/limits/LimitContinuationStore';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { IncomingMessage } from '../../../../types/chat';
import type { LimitContinuation } from '../../../../types/limits';
import { scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import { InterruptedTask } from '../InterruptedTask';
import {
  bindInterruptedTaskMocks,
  type InterruptedTaskMocks,
} from './__mocks__/InterruptedTask.mock';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
/** Monday 2026-12-07, 10:00 UTC: 11:00 in Warsaw (the owner's default zone). */
const NOW = Date.parse('2026-12-07T10:00:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const minutes = (count: number, seconds = 0): number =>
  NOW_SECONDS + count * SECONDS_PER_MINUTE + seconds;
/** A short limit: it resets in 2 minutes (11:02 in Warsaw), well before the idle stop. */
const SHORT_RESET = minutes(2);
/** The 5-hour limit in 2 hours (13:00 in Warsaw). */
const FIVE_HOUR_RESET = NOW_SECONDS + 2 * SECONDS_PER_HOUR;
/** The weekly limit on Thursday 2026-12-10, 07:00 UTC (08:00 in Warsaw). */
const WEEKLY_RESET = Date.parse('2026-12-10T07:00:00Z') / MS_PER_SECOND;
const STEPS = 3;
const QUEUED: IncomingMessage = { text: 'also add a test', date: NOW_SECONDS, message_id: 7 };
const SLEEP_NOTICE = '\n💤 sleeps';
const KEY = LIMIT_CONTINUATION.KEY;

/** The owner's task a plan limit interrupted: wait or schedule, the line, the queue, the continuation. */
describe('InterruptedTask', () => {
  let mocks: InterruptedTaskMocks;
  let task: InterruptedTask;
  let store: LimitContinuationStore;
  let i18n: Translator;
  let resumed: IncomingMessage[][];

  /** A new run (`nextRun`: on the same bucket). */
  function build(env: Record<string, string> = {}, nextRun = false): void {
    const container = createTestContainer();
    mocks = bindInterruptedTaskMocks(container, env, nextRun ? mocks.bucket : undefined);
    task = container.get(InterruptedTask);
    store = container.get(LimitContinuationStore);
    i18n = container.get(Translator);
    resumed = [];
    task.onResume = async (queue) => {
      resumed.push(queue);
    };
    mocks.state.lastOwnerActivity = NOW;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    build();
  });

  afterEach(useRealTimers);

  /** The record in the bucket. */
  const record = (): LimitContinuation =>
    JSON.parse(String(mocks.bucket.read(KEY))) as LimitContinuation;

  /** The limit that refused the turn, as RateLimits gives it. */
  function refusedBy(resetsAt: number, type = 'five_hour', approximate = false): void {
    mocks.limits.current.mockReturnValue({
      type,
      resetsAt,
      ...(approximate ? { approximate } : {}),
    });
    mocks.limits.limitedSince.mockReturnValue(NOW);
  }

  describe('wait in-process or schedule (the idle stop 10 min after the refused turn, the buffer 2 min)', () => {
    it.each([
      ['7:59', minutes(7, 59), 'wait'],
      ['8:00 (the exact boundary is scheduled)', minutes(8), 'scheduled'],
      ['9:00', minutes(9), 'scheduled'],
      ['10:00', minutes(10), 'scheduled'],
      ['2 hours', FIVE_HOUR_RESET, 'scheduled'],
    ])('a reset in %s: %s', (_label, reset, mode) => {
      mocks.limits.limitedSince.mockReturnValue(NOW);
      expect(task.modeFor(reset)).toBe(mode);
    });

    it("counts from the owner's last message when it is later than the refused turn", () => {
      mocks.limits.limitedSince.mockReturnValue(NOW);
      mocks.state.lastOwnerActivity = NOW + SECONDS_PER_MINUTE * MS_PER_SECOND;
      expect(task.modeFor(minutes(8, 59))).toBe('wait');
      expect(task.modeFor(minutes(9))).toBe('scheduled');
    });

    it('the buffer comes from LIMIT_WAIT_BUFFER_SECONDS (the idle time from IDLE_TIMEOUT_SECONDS)', () => {
      build({ IDLE_TIMEOUT_SECONDS: '300', LIMIT_WAIT_BUFFER_SECONDS: '60' });
      mocks.limits.limitedSince.mockReturnValue(NOW);
      expect(task.modeFor(minutes(3, 59))).toBe('wait');
      expect(task.modeFor(minutes(4))).toBe('scheduled');
    });
  });

  describe('a short limit: the worker waits and continues by itself', () => {
    it('the line says when, with ✖️; the record waits; the worker stays up', async () => {
      refusedBy(SHORT_RESET);

      const line = await task.onRefusedTurn(STEPS);

      expect(line?.text).toBe(
        "⛔ Claude limit reached (5-hour), resets Mon 11:02 (in 2m). The bot commands (/context, /background, /mode …) work now too.\n⏯ The task stopped after 3 steps; I'll continue it at 11:02. Your messages until then are queued and go to Claude with it."
      );
      expect(line?.keyboard).toEqual({
        inline_keyboard: [[{ text: "✖️ Don't continue", callback_data: 'f|lc:wait' }]],
      });
      expect(record()).toMatchObject({
        state: 'active',
        mode: 'wait',
        limitType: 'five_hour',
        resetsAt: SHORT_RESET,
        continueAt: SHORT_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS,
        taskId: null,
        steps: STEPS,
        queue: [],
      });
      expect(task.waiting()).toBe(true);
      expect(mocks.limits.sleepNotice).not.toHaveBeenCalled();
    });

    it('at the reset (and its margin) the task continues: "▶️", the record done, the worker free to sleep', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);

      await vi.advanceTimersByTimeAsync(
        (SHORT_RESET - NOW_SECONDS + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS) * MS_PER_SECOND -
          MS_PER_SECOND
      );
      expect(resumed).toEqual([]);
      await vi.advanceTimersByTimeAsync(MS_PER_SECOND);

      expect(mocks.chat.say).toHaveBeenCalledWith(
        '▶️ Limit reset: continuing the interrupted task'
      );
      expect(resumed).toEqual([[]]);
      expect(record().state).toBe('done');
      expect(task.waiting()).toBe(false);
    });

    it('a message meanwhile is queued (only the queue line) and goes after the continuation note, in one delivery', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);

      expect(await task.queue(QUEUED)).toBe(true);
      expect(mocks.chat.say).toHaveBeenCalledTimes(1);
      expect(mocks.chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 11:02.');
      // The decision stays: still waiting in-process, no scheduled task
      expect(task.waiting()).toBe(true);
      expect(record().mode).toBe('wait');

      await vi.runOnlyPendingTimersAsync();

      expect(mocks.chat.say).toHaveBeenLastCalledWith(
        '▶️ Limit reset: continuing the interrupted task, then your queued message (1)'
      );
      expect(resumed).toEqual([[QUEUED]]);
      expect(record().queue).toEqual([]);
    });

    it('"✖️ Don\'t continue" meanwhile (the fast lane cancelled it): nothing continues at the reset', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);
      await store.cancel();

      await vi.runOnlyPendingTimersAsync();

      expect(resumed).toEqual([]);
      expect(task.waiting()).toBe(false);
      expect(await task.queue(QUEUED)).toBe(false);
    });

    it("a reset known only from Claude Code's text waits its margin too (the text's minute is cut down)", async () => {
      refusedBy(SHORT_RESET, 'five_hour', true);
      await task.onRefusedTurn(STEPS);
      expect(record()).toMatchObject({
        resetsAt: SHORT_RESET,
        approximate: true,
        continueAt: SHORT_RESET + SECONDS_PER_MINUTE + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS,
      });
    });

    it('a failure of the continuation is reported (critical), the worker goes on', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      const error = new Error('Telegram down');
      task.onResume = async () => {
        throw error;
      };

      await vi.runOnlyPendingTimersAsync();

      expect(mocks.failures.critical).toHaveBeenCalledWith(
        expect.objectContaining({ what: 'failure.limitContinuation', error })
      );
    });

    it('in Ukrainian', async () => {
      i18n.setLanguage('uk');
      refusedBy(SHORT_RESET);
      const line = await task.onRefusedTurn(STEPS);
      expect(line?.text).toBe(
        '⛔ Ліміт Claude вичерпано (5-годинний), скинеться пн 11:02 (через 2m). Команди бота (/context, /background, /mode …) працюють і зараз.\n⏯ Задача зупинилась після 3 кроків; продовжу її о 11:02. Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.'
      );
      expect(line?.keyboard.inline_keyboard[0][0].text).toBe('✖️ Не продовжувати');
      await task.queue(QUEUED);
      expect(mocks.chat.say).toHaveBeenCalledWith('📥 У черзі: піде до Claude о 11:02.');
    });
  });

  describe('a longer limit: a scheduled task continues it after the idle stop', () => {
    it('the 5-hour limit: a one-off task at the reset + 1 min, the line with ✖️ and the sleep notice', async () => {
      refusedBy(FIVE_HOUR_RESET);
      mocks.limits.sleepNotice.mockReturnValue(SLEEP_NOTICE);

      const line = await task.onRefusedTurn(STEPS);

      const saved = record();
      expect(saved).toMatchObject({
        state: 'active',
        mode: 'scheduled',
        continueAt: FIVE_HOUR_RESET + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS,
      });
      const scheduled = JSON.parse(String(mocks.bucket.read(scheduledKey(String(saved.taskId)))));
      expect(scheduled).toEqual({
        id: saved.taskId,
        dueAt: '2026-12-07T12:01:00Z',
        timeZone: 'Europe/Warsaw',
        text: i18n.t('worker.limitScheduledTask'),
        createdAt: '2026-12-07T10:00:00Z',
      });
      expect(line?.text).toBe(
        "⛔ Claude limit reached (5-hour), resets Mon 13:00 (in 2h00m). The bot commands (/context, /background, /mode …) work now too.\n⏯ The task stopped after 3 steps; I'll continue it at 13:01. Your messages until then are queued and go to Claude with it.\n💤 sleeps"
      );
      expect(line?.keyboard.inline_keyboard[0][0].callback_data).toBe(`f|lc:${saved.taskId}`);
      expect(task.waiting()).toBe(false);
    });

    it('the weekly limit: the scheduled task on its day; the line names the day', async () => {
      refusedBy(WEEKLY_RESET, 'seven_day');

      const line = await task.onRefusedTurn(0);

      const saved = record();
      expect(JSON.parse(String(mocks.bucket.read(scheduledKey(String(saved.taskId))))).dueAt).toBe(
        '2026-12-10T07:01:00Z'
      );
      expect(line?.text).toContain('⛔ Claude limit reached (weekly), resets Thu 08:00');
      expect(line?.text).toContain("⏯ I'll pass your request to Claude at Thu 08:01.");
    });

    it('a message during the limit is queued in the record (it survives the worker’s sleep)', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);

      expect(await task.queue(QUEUED)).toBe(true);
      expect(record().queue).toEqual([QUEUED]);
      expect(mocks.chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 13:01.');
    });

    it('the scheduled task arriving (the next run): the session continues with the queue; its text never goes on', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);
      const taskId = String(record().taskId);
      vi.setSystemTime((FIVE_HOUR_RESET + SECONDS_PER_MINUTE) * MS_PER_SECOND);
      build({}, true);
      await task.load();

      const handled = await task.beforeDelivery({
        text: '[Scheduled task …]',
        message_id: `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${taskId}` as never,
      });

      expect(handled).toBe(true);
      expect(resumed).toEqual([[QUEUED]]);
      expect(record().state).toBe('done');
      expect(mocks.bucket.read(scheduledKey(taskId))).toBeNull();
      // Arriving again (a retried delivery): nothing more
      expect(
        await task.beforeDelivery({
          message_id: `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${taskId}` as never,
        })
      ).toBe(true);
      expect(resumed).toHaveLength(1);
    });

    it("the owner's message after the reset, before the scheduled task: the continuation first, then the message", async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      vi.setSystemTime((FIVE_HOUR_RESET + 1) * MS_PER_SECOND);

      expect(await task.beforeDelivery(QUEUED)).toBe(false);
      expect(resumed).toEqual([[]]);
      expect(mocks.bucket.read(scheduledKey(String(record().taskId)))).toBeNull();
    });
  });

  describe('nothing to continue', () => {
    it('an unknown reset: no continuation (the plain limit line)', async () => {
      mocks.limits.current.mockReturnValue({ type: 'five_hour', resetsAt: null });
      expect(await task.onRefusedTurn(STEPS)).toBeNull();
      expect(mocks.bucket.read(KEY)).toBeNull();
    });

    it('none planned: a message is not queued; an ordinary message reads nothing', async () => {
      expect(await task.queue(QUEUED)).toBe(false);
      expect(await task.beforeDelivery(QUEUED)).toBe(false);
      expect(mocks.chat.say).not.toHaveBeenCalled();
    });

    it(`a full queue (${LIMIT_CONTINUATION.QUEUE_MAX}): the next message is not kept`, async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      for (let i = 0; i < LIMIT_CONTINUATION.QUEUE_MAX; i++)
        expect(await task.queue(QUEUED)).toBe(true);
      expect(await task.queue(QUEUED)).toBe(false);
    });

    it('a second refusal of the same limit keeps the plan and its queue', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);
      await task.onRefusedTurn(1);
      expect(record().queue).toEqual([QUEUED]);
    });
  });

  describe('load (a new run)', () => {
    it('a continuation that waits in-process: its limit known again, the wait armed again', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      build({}, true);

      await task.load();

      expect(mocks.limits.restore).toHaveBeenCalledWith({
        type: 'five_hour',
        resetsAt: SHORT_RESET,
      });
      expect(task.waiting()).toBe(true);
      await vi.runOnlyPendingTimersAsync();
      expect(resumed).toEqual([[]]);
    });

    it('a cancelled or finished one: nothing', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await store.cancel();
      build({}, true);

      await task.load();

      expect(mocks.limits.restore).not.toHaveBeenCalled();
      expect(task.waiting()).toBe(false);
      expect(await task.queue(QUEUED)).toBe(false);
    });
  });
});
