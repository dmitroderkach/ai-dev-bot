import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMIT_CONTINUATION } from '../../../../constants/limits';
import { Translator } from '../../../../i18n/Translator';
import { ClaudeTokenIdentity } from '../../../../services/limits/ClaudeTokenIdentity';
import {
  LimitContinuationStore,
  newContinuation,
} from '../../../../services/limits/LimitContinuationStore';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { IncomingMessage } from '../../../../types/chat';
import type { LimitContinuation } from '../../../../types/limits';
import { SCHEDULED_PREFIX, scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import { InterruptedTask } from '../InterruptedTask';
import {
  bindInterruptedTaskMocks,
  pressDontContinue,
  type InterruptedTaskMocks,
} from './__mocks__/InterruptedTask.mock';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
/** Monday 2026-12-07, 10:00 UTC: 11:00 in Warsaw (the owner's default zone). */
const NOW = Date.parse('2026-12-07T10:00:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
/** A limit that resets in 2 minutes (11:02 in Warsaw). */
const SHORT_RESET = NOW_SECONDS + 2 * SECONDS_PER_MINUTE;
/** The 5-hour limit in 2 hours (13:00 in Warsaw). */
const FIVE_HOUR_RESET = NOW_SECONDS + 2 * SECONDS_PER_HOUR;
/** The weekly limit on Thursday 2026-12-10, 07:00 UTC (08:00 in Warsaw). */
const WEEKLY_RESET = Date.parse('2026-12-10T07:00:00Z') / MS_PER_SECOND;
const STEPS = 3;
/** A stop 5 s after the reset, before the running worker's margin (15 s) is over. */
const STOP_AFTER_RESET_SECONDS = 5;
const QUEUED: IncomingMessage = { text: 'also add a test', date: NOW_SECONDS, message_id: 7 };
const SLEEP_NOTICE = '\n💤 sleeps';
const KEY = LIMIT_CONTINUATION.KEY;
const PUT = 'PutObjectCommand';
const GET = 'GetObjectCommand';
const RESUMED = '▶️ Limit reset: continuing the interrupted task';
/** This run's Claude token, and the one the owner replaced it with. */
const TOKEN = 'sk-ant-oat01-first-token';
const NEW_TOKEN = 'sk-ant-oat01-replacement';
const SECOND: IncomingMessage = { text: 'and the docs', date: NOW_SECONDS, message_id: 8 };
const REFUSED_LINE =
  '⛔ Claude limit reached (5-hour), resets Mon 11:02 (in 2m). The bot commands (/context, /background, /mode …) work now too.\n⏯ Your request goes to Claude by itself after the reset (at 11:02). Your messages until then are queued and go with it.';
/** A background task's notification a refused turn of Claude's own was for. */
const NOTIFICATION = '[Background task "Tests" (bg-2) completed: exit code 0]';
const SHORT_LINE =
  '⛔ Claude limit reached (5-hour), resets Mon 11:02 (in 2m). The bot commands (/context, /background, /mode …) work now too.\n⏯ The task stopped after 3 steps; it continues by itself after the reset (at 11:02). Your messages until then are queued and go to Claude with it.';

/** The owner's task a plan limit interrupted: continued in-process, or by a scheduled task once the worker stops. */
describe('InterruptedTask', () => {
  let mocks: InterruptedTaskMocks;
  let task: InterruptedTask;
  let store: LimitContinuationStore;
  let i18n: Translator;
  let resumed: IncomingMessage[][];
  /** Per continuation sent: whether a task was interrupted (false: only the refused messages went). */
  let interruptedFlags: boolean[];
  let prompts: (string | undefined)[];
  let token: ClaudeTokenIdentity;

  /** A new run (`nextRun`: on the same bucket) with the Claude token `claudeToken`. */
  function build(env: Record<string, string> = {}, nextRun = false, claudeToken = TOKEN): void {
    const container = createTestContainer();
    mocks = bindInterruptedTaskMocks(container, env, nextRun ? mocks.bucket : undefined);
    task = container.get(InterruptedTask);
    store = container.get(LimitContinuationStore);
    i18n = container.get(Translator);
    token = container.get(ClaudeTokenIdentity);
    token.set(claudeToken);
    resumed = [];
    interruptedFlags = [];
    prompts = [];
    task.onResume = async (queue, interrupted, prompt) => {
      resumed.push(queue);
      interruptedFlags.push(interrupted);
      prompts.push(prompt);
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    build();
  });

  afterEach(useRealTimers);

  /** The record in the bucket. */
  const record = (): LimitContinuation =>
    JSON.parse(String(mocks.bucket.read(KEY))) as LimitContinuation;

  /** The scheduled task of the record (null: none in the bucket). */
  const scheduledTask = (): Record<string, unknown> | null => {
    const taskId = record().taskId;
    const text = taskId ? mocks.bucket.read(scheduledKey(taskId)) : null;
    return text ? (JSON.parse(String(text)) as Record<string, unknown>) : null;
  };

  /** The keys of the scheduled tasks in the bucket. */
  const scheduledKeys = (): string[] =>
    [...mocks.bucket.objects.keys()].filter((key) => key.startsWith(SCHEDULED_PREFIX));

  /** The limit that refused the turn, as RateLimits gives it. */
  function refusedBy(resetsAt: number, type = 'five_hour', approximate = false): void {
    mocks.limits.current.mockReturnValue({
      type,
      resetsAt,
      ...(approximate ? { approximate } : {}),
    });
  }

  /** dev-bot's message of the due scheduled task `taskId`. */
  const scheduledMessage = (taskId: string): IncomingMessage => ({
    text: '[Scheduled task …]',
    message_id: `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${taskId}` as never,
  });

  /** Wait until `seconds` (unix) with the in-process timers running. */
  async function advanceTo(seconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(seconds * MS_PER_SECOND - Date.now());
  }

  describe('a refused owner turn: the continuation is active', () => {
    it('the line says the task continues by itself after the reset, with ✖️ and the sleep notice; no scheduled task yet', async () => {
      refusedBy(SHORT_RESET);
      mocks.limits.sleepNotice.mockReturnValue(SLEEP_NOTICE);

      const line = await task.onRefusedTurn(STEPS);

      expect(line?.text).toBe(`${SHORT_LINE}${SLEEP_NOTICE}`);
      // The notice of a continuing task: the work continues by itself after the reset
      expect(mocks.limits.sleepNotice).toHaveBeenCalledWith({ continuing: true });
      expect(line?.keyboard).toEqual({
        inline_keyboard: [[{ text: "✖️ Don't continue", callback_data: `f|lc:${SHORT_RESET}` }]],
      });
      expect(record()).toEqual({
        state: 'active',
        limitType: 'five_hour',
        resetsAt: SHORT_RESET,
        continueAt: SHORT_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS,
        taskId: null,
        steps: STEPS,
        lane: 'worker',
        createdAt: '2026-12-07T10:00:00.000Z',
        queue: [],
        tokenHash: token.current,
      });
    });

    it('the weekly limit, no steps yet: the request goes to Claude after the reset; the line names the day', async () => {
      refusedBy(WEEKLY_RESET, 'seven_day');

      const line = await task.onRefusedTurn(0);

      expect(line?.text).toContain('⛔ Claude limit reached (weekly), resets Thu 08:00');
      expect(line?.text).toContain(
        '⏯ Your request goes to Claude by itself after the reset (at Thu 08:00).'
      );
    });

    it("a reset known only from Claude Code's text continues after its margin too (the text's minute is cut down)", async () => {
      refusedBy(SHORT_RESET, 'five_hour', true);
      await task.onRefusedTurn(STEPS);
      expect(record()).toMatchObject({
        resetsAt: SHORT_RESET,
        approximate: true,
        continueAt: SHORT_RESET + SECONDS_PER_MINUTE + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS,
      });
    });

    it('in Ukrainian', async () => {
      i18n.setLanguage('uk');
      refusedBy(SHORT_RESET);
      const line = await task.onRefusedTurn(STEPS);
      expect(line?.text).toBe(
        '⛔ Ліміт Claude вичерпано (5-годинний), скинеться пн 11:02 (через 2m). Команди бота (/context, /background, /mode …) працюють і зараз.\n⏯ Задача зупинилась після 3 кроків; вона продовжиться сама після скидання (о 11:02). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.'
      );
      expect(line?.keyboard?.inline_keyboard[0][0].text).toBe('✖️ Не продовжувати');
      await task.queue(QUEUED);
      expect(mocks.chat.say).toHaveBeenCalledWith('📥 У черзі: піде до Claude о 11:02.');
    });
  });

  describe('the reset while the worker runs: it continues the task itself', () => {
    it('at the reset and its margin: "▶️", the note to Claude, the record done', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);

      await advanceTo(SHORT_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS - 1);
      expect(resumed).toEqual([]);
      await vi.advanceTimersByTimeAsync(MS_PER_SECOND);

      expect(mocks.chat.say).toHaveBeenCalledWith(RESUMED);
      expect(resumed).toEqual([[]]);
      expect(record().state).toBe('done');
    });

    it("Claude's own turn for a background result: its line says so, its notifications go again at the reset", async () => {
      refusedBy(SHORT_RESET);
      const line = await task.onRefusedTurn(0, { background: true, prompt: NOTIFICATION });

      expect(line?.text).toContain(
        "⏯ Claude's turn for a background task's result continues by itself after the reset (at 11:02)."
      );
      expect(line?.keyboard).toBeDefined();
      expect(record()).toMatchObject({ prompt: NOTIFICATION, steps: 0 });
      expect(record().queueOnly).toBeUndefined();

      await advanceTo(SHORT_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS);

      expect(prompts).toEqual([NOTIFICATION]);
      expect(interruptedFlags).toEqual([true]);
    });

    it('the same for a long limit the worker is still up for (no decision by the reset time)', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);

      await advanceTo(FIVE_HOUR_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS);

      expect(resumed).toEqual([[]]);
      expect(scheduledKeys()).toEqual([]);
    });

    it('a message meanwhile is queued (only the queue line) and goes after the continuation note, in one delivery', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);

      expect(await task.queue(QUEUED)).toBe(true);
      expect(mocks.chat.say).toHaveBeenCalledTimes(1);
      expect(mocks.chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 11:02.');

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
      // While the limit lasts a message neither joins nor begins one (the limit line then)
      expect(await task.queue(QUEUED)).toBe(false);

      await vi.runOnlyPendingTimersAsync();

      expect(resumed).toEqual([]);
      expect(record().state).toBe('cancelled');
    });

    it('the reset while the worker stops: nothing continues in-process', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      mocks.state.requestStop('sigterm');

      await vi.runOnlyPendingTimersAsync();

      expect(resumed).toEqual([]);
      expect(record().state).toBe('active');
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
  });

  describe('the worker stops before the reset: a scheduled task continues it', () => {
    it('a one-off task at the reset + 1 min, in the record; nothing in-process any more', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);

      await task.scheduleAtStop();

      const saved = record();
      expect(saved).toMatchObject({
        state: 'active',
        continueAt: FIVE_HOUR_RESET + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS,
        queue: [QUEUED],
      });
      expect(scheduledTask()).toEqual({
        id: saved.taskId,
        dueAt: '2026-12-07T12:01:00Z',
        timeZone: 'Europe/Warsaw',
        text: i18n.t('worker.limitScheduledTask'),
        createdAt: '2026-12-07T10:00:00Z',
      });
      await vi.runAllTimersAsync();
      expect(resumed).toEqual([]);
    });

    it('the weekly limit: the task on its day', async () => {
      refusedBy(WEEKLY_RESET, 'seven_day');
      await task.onRefusedTurn(0);

      await task.scheduleAtStop();

      expect(scheduledTask()?.dueAt).toBe('2026-12-10T07:01:00Z');
    });

    it('the reset already past (the margin not over yet): the task is due a minute after the stop', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      const stopAt = SHORT_RESET + STOP_AFTER_RESET_SECONDS;
      vi.setSystemTime(stopAt * MS_PER_SECOND);

      await task.scheduleAtStop();

      expect(record().continueAt).toBe(stopAt + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS);
      expect(scheduledTask()?.dueAt).toBe('2026-12-07T10:03:05Z');
    });

    it('"✖️ Don\'t continue" pressed before the stop: no task', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await store.cancel();

      await task.scheduleAtStop();

      expect(record()).toMatchObject({ state: 'cancelled', taskId: null });
      expect(scheduledKeys()).toEqual([]);
    });

    it('continued already, or none: no task', async () => {
      await task.scheduleAtStop();
      expect([...mocks.bucket.objects.keys()]).toEqual([]);

      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      await vi.runOnlyPendingTimersAsync();
      await task.scheduleAtStop();
      expect(record()).toMatchObject({ state: 'done', taskId: null });
    });

    it('the record write failing: no task written, the failure passed on', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      const error = new Error('S3 down');
      vi.spyOn(store, 'reserveTask').mockRejectedValue(error);

      await expect(task.scheduleAtStop()).rejects.toBe(error);

      expect(scheduledKeys()).toEqual([]);
    });

    it('the task write failing: its reserved id cleared again (the next run continues it itself), the failure passed on', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      mocks.bucket.before(PUT, SCHEDULED_PREFIX, async () => {
        throw new Error('S3 down');
      });

      await expect(task.scheduleAtStop()).rejects.toThrow('S3 down');

      expect(record()).toMatchObject({ state: 'active', taskId: null });
      expect(scheduledKeys()).toEqual([]);
    });
  });

  /**
   * "✖️ Don't continue" while the worker stops and writes the scheduled task (the fast lane's press: the record
   * cancelled, the task id found there removed): every interleaving of the two writers ends cancelled with no task, and
   * a task that came anyway would be dropped.
   */
  describe('"✖️ Don\'t continue" while the worker writes the scheduled task at its stop', () => {
    /** Where the press lands in the stop's steps (each a hook just before that S3 command of the stop). */
    const INTERLEAVINGS: [string, (press: () => Promise<void>) => void][] = [
      [
        'between the stop’s read and its reservation of the task id',
        (press) => mocks.bucket.before(PUT, KEY, press),
      ],
      [
        'between the reservation and the task write (the press removes a task not written yet)',
        (press) => mocks.bucket.before(PUT, SCHEDULED_PREFIX, press),
      ],
      [
        'between the task write and the stop’s second read',
        (press) =>
          mocks.bucket.before(PUT, SCHEDULED_PREFIX, async () =>
            mocks.bucket.before(GET, KEY, press)
          ),
      ],
      ['after the stop (the worker asleep)', () => undefined],
    ];

    for (const [when, interleave] of INTERLEAVINGS)
      it(`pressed ${when}: cancelled, no scheduled task`, async () => {
        refusedBy(FIVE_HOUR_RESET);
        await task.onRefusedTurn(STEPS);
        await task.queue(QUEUED);
        let outcome = '';
        const press = async (): Promise<void> => {
          outcome = await pressDontContinue(store, FIVE_HOUR_RESET);
        };
        interleave(press);

        await task.scheduleAtStop();
        if (!outcome) await press();

        expect(outcome).toBe('cancelled');
        expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
        expect(scheduledKeys()).toEqual([]);
        // A task id the stop reserved stays in the record: its task, should it come anyway, is dropped
        const taskId = record().taskId;
        if (taskId) {
          build({}, true);
          await task.load();
          expect(await task.beforeDelivery(scheduledMessage(taskId))).toBe(true);
          expect(resumed).toEqual([]);
        }
      });

    it('pressed twice around the stop: one cancel, the second finds it cancelled', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      const outcomes: string[] = [];
      mocks.bucket.before(PUT, SCHEDULED_PREFIX, async () => {
        outcomes.push(await pressDontContinue(store, FIVE_HOUR_RESET));
      });

      await task.scheduleAtStop();
      outcomes.push(await pressDontContinue(store, FIVE_HOUR_RESET));

      expect(outcomes).toEqual(['cancelled', 'already-cancelled']);
      expect(scheduledKeys()).toEqual([]);
    });
  });

  /** "✖️ Don't continue" at the same moment as the owner's message or a worker start: consistent with the final state. */
  describe('"✖️ Don\'t continue" at the same moment as a message or a start', () => {
    beforeEach(async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
    });

    it('the press between the message’s read and its write: not queued (the caller gives the limit line), nothing lost silently', async () => {
      mocks.bucket.before(PUT, KEY, async () => {
        await pressDontContinue(store, FIVE_HOUR_RESET);
      });

      expect(await task.queue(QUEUED)).toBe(false);

      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
    });

    it('the message queued first: "📥 Queued", then the press drops it and says so (counted)', async () => {
      expect(await task.queue(QUEUED)).toBe(true);
      const result = await store.cancel(FIVE_HOUR_RESET);
      expect(result.outcome === 'cancelled' && result.record.queue).toEqual([QUEUED]);
      await vi.runAllTimersAsync();
      expect(resumed).toEqual([]);
    });

    it('the press before a new run reads the record: the run knows no continuation', async () => {
      build({}, true);
      mocks.bucket.before(GET, KEY, async () => {
        await pressDontContinue(store, FIVE_HOUR_RESET);
      });

      await task.load();
      await vi.runAllTimersAsync();

      expect(mocks.limits.restore).not.toHaveBeenCalled();
      expect(resumed).toEqual([]);
      expect(await task.queue(QUEUED)).toBe(false);
    });

    it('the press just after a new run read it (the continuation armed): nothing continues at the reset', async () => {
      build({}, true);
      await task.load();
      expect(mocks.limits.restore).toHaveBeenCalled();

      await pressDontContinue(store, FIVE_HOUR_RESET);
      await vi.runAllTimersAsync();

      expect(resumed).toEqual([]);
      expect(record().state).toBe('cancelled');
    });

    it('a run that stops again with the task already set: the same task, no second one', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await task.scheduleAtStop();
      const first = record().taskId;
      build({}, true);
      await task.load();

      await task.scheduleAtStop();

      expect(record().taskId).toBe(first);
      expect(scheduledKeys()).toHaveLength(1);
    });
  });

  describe('the next run', () => {
    /** A continuation left to its scheduled task by a stopped run (with one queued message); its task id. */
    async function stoppedRun(): Promise<string> {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);
      await task.scheduleAtStop();
      return String(record().taskId);
    }

    it('the task fired (dev-bot handed it over) and "✖️ Don\'t continue" pressed before this run delivers it: dropped, no continuation', async () => {
      const taskId = await stoppedRun();
      vi.setSystemTime((FIVE_HOUR_RESET + SECONDS_PER_MINUTE) * MS_PER_SECOND);
      // dev-bot removes a due task before it sends it
      mocks.bucket.objects.delete(scheduledKey(taskId));
      build({}, true);
      await task.load();

      expect(await pressDontContinue(store, FIVE_HOUR_RESET)).toBe('cancelled');
      expect(await task.beforeDelivery(scheduledMessage(taskId))).toBe(true);

      await vi.runAllTimersAsync();
      expect(resumed).toEqual([]);
      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
    });

    it('pressed while the continuation runs, and after it: "continued", the running turn untouched', async () => {
      const taskId = await stoppedRun();
      vi.setSystemTime((FIVE_HOUR_RESET + SECONDS_PER_MINUTE) * MS_PER_SECOND);
      build({}, true);
      await task.load();
      let pressed = '';
      task.onResume = async (queue) => {
        // The owner presses while the continuation's turn starts
        pressed = await pressDontContinue(store, FIVE_HOUR_RESET);
        resumed.push(queue);
      };

      expect(await task.beforeDelivery(scheduledMessage(taskId))).toBe(true);

      expect(pressed).toBe('continued');
      expect(resumed).toEqual([[QUEUED]]);
      expect(record().state).toBe('done');
      expect(await pressDontContinue(store, FIVE_HOUR_RESET)).toBe('continued');
    });

    it('the scheduled task arriving: the session continues with the queue; its text never goes on; once', async () => {
      const taskId = await stoppedRun();
      vi.setSystemTime((FIVE_HOUR_RESET + SECONDS_PER_MINUTE) * MS_PER_SECOND);
      build({}, true);
      await task.load();

      expect(await task.beforeDelivery(scheduledMessage(taskId))).toBe(true);

      expect(resumed).toEqual([[QUEUED]]);
      expect(record().state).toBe('done');
      expect(mocks.bucket.read(scheduledKey(taskId))).toBeNull();
      // Arriving again (a retried delivery), and the run's own timers: nothing more
      expect(await task.beforeDelivery(scheduledMessage(taskId))).toBe(true);
      await vi.runAllTimersAsync();
      expect(resumed).toHaveLength(1);
    });

    it('a run started after the reset with the task still to come: it waits for the task (no second continuation)', async () => {
      await stoppedRun();
      vi.setSystemTime((FIVE_HOUR_RESET + 1) * MS_PER_SECOND);
      build({}, true);

      await task.load();
      await vi.runAllTimersAsync();

      expect(resumed).toEqual([]);
      expect(mocks.limits.restore).not.toHaveBeenCalled();
    });

    it("the owner's message after the reset, before the scheduled task: the continuation first, then the message", async () => {
      await stoppedRun();
      vi.setSystemTime((FIVE_HOUR_RESET + 1) * MS_PER_SECOND);
      build({}, true);
      await task.load();

      expect(await task.beforeDelivery({ ...QUEUED, message_id: 8 })).toBe(false);
      expect(resumed).toEqual([[QUEUED]]);
    });

    it('a run started while the limit lasts (/up): the limit known again, the run continues the task itself, the task removed', async () => {
      const taskId = await stoppedRun();
      build({}, true);

      await task.load();

      expect(mocks.limits.restore).toHaveBeenCalledWith({
        type: 'five_hour',
        resetsAt: FIVE_HOUR_RESET,
      });
      await advanceTo(FIVE_HOUR_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS);
      expect(resumed).toEqual([[QUEUED]]);
      expect(mocks.bucket.read(scheduledKey(taskId))).toBeNull();
    });

    it('a run after the reset with no scheduled task (the last run was killed): it continues at once', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      vi.setSystemTime((SHORT_RESET + SECONDS_PER_MINUTE) * MS_PER_SECOND);
      build({}, true);

      await task.load();
      await vi.runAllTimersAsync();

      expect(resumed).toEqual([[]]);
    });

    it('a cancelled one: nothing', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      await store.cancel();
      build({}, true);

      await task.load();
      await vi.runAllTimersAsync();

      expect(mocks.limits.restore).not.toHaveBeenCalled();
      expect(resumed).toEqual([]);
      expect(await task.queue(QUEUED)).toBe(false);
    });
  });

  describe("the owner's message refused while the limit lasts (no task interrupted)", () => {
    it('it begins the continuation, first in its queue: the limit line with ✖️ once, then only "📥 Queued"', async () => {
      refusedBy(SHORT_RESET);

      expect(await task.queue(QUEUED)).toBe(true);
      expect(await task.queue(SECOND)).toBe(true);

      expect(mocks.chat.call).toHaveBeenCalledExactlyOnceWith('sendMessage', {
        text: REFUSED_LINE,
        reply_markup: {
          inline_keyboard: [[{ text: "✖️ Don't continue", callback_data: `f|lc:${SHORT_RESET}` }]],
        },
      });
      expect(mocks.chat.say).toHaveBeenCalledExactlyOnceWith(
        '📥 Queued: it goes to Claude at 11:02.'
      );
      expect(record()).toMatchObject({
        state: 'active',
        queueOnly: true,
        steps: 0,
        queue: [QUEUED, SECOND],
      });
    });

    it('at the reset the messages go by themselves (no task to continue): "▶️", the queue, nothing else', async () => {
      refusedBy(SHORT_RESET);
      await task.queue(QUEUED);

      await vi.runOnlyPendingTimersAsync();

      expect(mocks.chat.say).toHaveBeenLastCalledWith(
        '▶️ Limit reset: your queued message (1) goes to Claude'
      );
      expect(resumed).toEqual([[QUEUED]]);
      expect(interruptedFlags).toEqual([false]);
    });

    it('the worker stops before the reset: the scheduled task sends the messages', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.queue(QUEUED);

      await task.scheduleAtStop();

      expect(scheduledTask()).toMatchObject({
        text: "↪️ Send Claude the messages queued during Claude's limit",
      });
    });

    it("then the worker's own turn refused: the task joins the continuation (the queue kept), continued first", async () => {
      refusedBy(SHORT_RESET);
      await task.queue(QUEUED);

      const line = await task.onRefusedTurn(STEPS);

      // The same limit episode: only "📥 Queued", never a second "✖️ Don't continue"
      expect(line).toEqual({ text: '📥 Queued: it goes to Claude at 11:02.' });
      expect(record()).toMatchObject({ steps: STEPS, queue: [QUEUED] });
      expect(record().queueOnly).toBeUndefined();
      await vi.runOnlyPendingTimersAsync();
      expect(interruptedFlags).toEqual([true]);
    });

    it('"✖️ Don\'t continue" pressed for this limit: a message begins nothing (the limit line then)', async () => {
      refusedBy(SHORT_RESET);
      await task.queue(QUEUED);
      await store.cancel(SHORT_RESET);
      build({}, true);
      refusedBy(SHORT_RESET);

      expect(await task.queue(SECOND)).toBe(false);
      expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
    });
  });

  describe("the fast lane's continuation (the owner's messages its own Claude refused)", () => {
    /** The fast lane began it: its refused message first in the queue, its limit resetting at `resetsAt`. */
    async function fastLaneBegan(resetsAt: number): Promise<void> {
      await store.begin(
        newContinuation(
          { type: 'five_hour', resetsAt },
          resetsAt,
          resetsAt + SECONDS_PER_MINUTE,
          0,
          [QUEUED],
          { lane: 'fast-lane' }
        )
      );
    }

    it('a running worker knows the limit but never takes it: not at the reset, nor before a message after it', async () => {
      await fastLaneBegan(SHORT_RESET);
      build({}, true);
      await task.load();
      expect(mocks.limits.restore).toHaveBeenCalled();

      await advanceTo(SHORT_RESET + SECONDS_PER_MINUTE);
      expect(await task.beforeDelivery({ text: 'and now?', message_id: 8 })).toBe(false);

      expect(resumed).toEqual([]);
      expect(record()).toMatchObject({ state: 'active', lane: 'fast-lane', queue: [QUEUED] });
    });

    it('the worker\'s own refused turn joins it: the record becomes the worker\'s, one ✖️ (only "📥" here), continued here with the queue', async () => {
      await fastLaneBegan(SHORT_RESET);
      refusedBy(SHORT_RESET);

      expect(await task.onRefusedTurn(STEPS)).toEqual({
        text: '📥 Queued: it goes to Claude at 11:03.',
      });
      expect(record()).toMatchObject({ lane: 'worker', steps: STEPS, queue: [QUEUED] });
      expect(record().queueOnly).toBeUndefined();

      await advanceTo(SHORT_RESET + LIMIT_CONTINUATION.RESUME_MARGIN_SECONDS);
      expect(resumed).toEqual([[QUEUED]]);
      expect(interruptedFlags).toEqual([true]);
    });
  });

  describe("the Claude token (the limit is the token's)", () => {
    it('a run with the same token: the limit lasts, the messages wait for the reset', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.queue(QUEUED);
      await task.scheduleAtStop();
      build({}, true);

      await task.load();
      await vi.advanceTimersByTimeAsync(MS_PER_SECOND);

      expect(mocks.limits.restore).toHaveBeenCalled();
      expect(resumed).toEqual([]);
    });

    it('a run with another token (the owner replaced it): no limit, the queue goes at once, its task removed', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.queue(QUEUED);
      await task.scheduleAtStop();
      const taskId = String(record().taskId);
      build({}, true, NEW_TOKEN);

      await task.load();
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.limits.restore).not.toHaveBeenCalled();
      expect(resumed).toEqual([[QUEUED]]);
      expect(record().state).toBe('done');
      expect(mocks.bucket.read(scheduledKey(taskId))).toBeNull();
    });

    it('a record without a token hash (an older version wrote it): the current token’s', async () => {
      refusedBy(FIVE_HOUR_RESET);
      await task.onRefusedTurn(STEPS);
      const { tokenHash: _hash, ...older } = record();
      mocks.bucket.objects.set(KEY, { text: JSON.stringify(older), etag: 'older' });
      build({}, true, NEW_TOKEN);

      await task.load();
      await vi.advanceTimersByTimeAsync(MS_PER_SECOND);

      expect(mocks.limits.restore).toHaveBeenCalled();
      expect(resumed).toEqual([]);
    });
  });

  describe('nothing to continue', () => {
    it('an unknown reset: no continuation (the plain limit line)', async () => {
      mocks.limits.current.mockReturnValue({ type: 'five_hour', resetsAt: null });
      expect(await task.onRefusedTurn(STEPS)).toBeNull();
      expect(mocks.bucket.read(KEY)).toBeNull();
    });

    it('none active: a message is not queued; an ordinary message reads nothing', async () => {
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

    it('a second refusal of the same limit keeps the continuation and its queue', async () => {
      refusedBy(SHORT_RESET);
      await task.onRefusedTurn(STEPS);
      await task.queue(QUEUED);
      await task.onRefusedTurn(1);
      expect(record().queue).toEqual([QUEUED]);
    });
  });
});
