import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { CLAUDE_LIMITS } from '../../../../constants/limits';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../../services/chat/PinnedStatus';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import { RateLimits } from '../RateLimits';
import { WorkerState } from '../../session/WorkerState';

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
/** Wednesday 2026-12-02, 16:00 UTC (17:00 in Warsaw, the default zone; 18:00 in Kyiv). */
const NOW = Date.parse('2026-12-02T16:00:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const KYIV = 'Europe/Kyiv';
/** In 2h15m: Wednesday 19:15 in Warsaw. */
const RESET = NOW_SECONDS + (2 * 60 + 15) * 60;
const RESET_UNTIL = '2h15m';
const RESET_WHEN = 'Wed 19:15';
const LATER_RESET = RESET + MS_PER_SECOND;
const PERCENT = 100;
const BELOW_WARNING = 0.5;
const FIRST_STEP = 0.85;
const SECOND_STEP = 0.92;
const OVER_LIMIT = 1.02;
/** A window longer than setTimeout can wait (~24 days). */
const MONTH_DAYS = 30;
const MONTH_RESET = NOW_SECONDS + MONTH_DAYS * 24 * 3600;
const SILENT = { silent: true };
/** IDLE_TIMEOUT_SECONDS of the tests: 5 minutes. */
const IDLE_SECONDS = 300;
const IDLE_MINUTES = 5;
/** In 3 minutes: sooner than the idle time (the worker continues before it could sleep). */
const SOON_RESET = NOW_SECONDS + 3 * 60;
/** Claude Code's refusal text: the weekly limit, its reset on a date in UTC (Monday 2026-12-07 01:00 UTC). */
const WEEKLY_TEXT = "You've hit your weekly limit · resets Dec 7, 1am (UTC)";
const WEEKLY_RESET = Date.parse('2026-12-07T01:00:00Z') / MS_PER_SECOND;
const BACKGROUND_TASK = { type: 'bash', description: 'watch', since: 0 };
const FIVE_HOUR = CLAUDE_LIMITS.NAMES.five_hour;

describe('RateLimits', () => {
  let state: WorkerState;
  let chat: MockProxy<Chat>;
  let pinned: MockProxy<PinnedStatus>;
  let bestEffort: MockProxy<BestEffort>;
  let session: MockProxy<Query>;
  let zone: OwnerTimeZone;
  let i18n: Translator;
  let limits: RateLimits;
  let text: ClaudeLimitText;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    state = new WorkerState();
    session = mock<Query>();
    state.session = session;
    chat = mock<Chat>();
    pinned = mock<PinnedStatus>();
    bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    i18n = container.get(Translator);
    zone = new OwnerTimeZone(i18n);
    container.bind(WorkerState).toInstance(state);
    container.bind(Chat).toInstance(chat);
    container.bind(PinnedStatus).toInstance(pinned);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(Config).toInstance(new Config({ IDLE_TIMEOUT_SECONDS: String(IDLE_SECONDS) }));
    container.bind(ClaudeLimitText).toSelf();
    container.bind(RateLimits).toSelf();
    limits = container.get(RateLimits);
    text = container.get(ClaudeLimitText);
  });

  afterEach(useRealTimers);

  const resetText = (when: string, until: string) => i18n.t('worker.resetsAt', { when, until });
  const warning = (utilization: number, limit: string, resetsAt: number | null) =>
    i18n.t('worker.limitWarning', {
      percent: `${Math.round(utilization * PERCENT)}%`,
      limit,
      reset: text.resetText(resetsAt),
    });

  describe('texts', () => {
    it("weekdayTimeText: the weekday and time in the owner's zone", () => {
      expect(limits.weekdayTimeText(NOW_SECONDS)).toBe('Wed 17:00');
      zone.set(KYIV);
      expect(limits.weekdayTimeText(NOW_SECONDS)).toBe('Wed 18:00');
    });
  });

  describe('onRateLimit', () => {
    it('keeps the windows and refreshes the pinned status; below 80% no warning', () => {
      limits.onRateLimit({
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: BELOW_WARNING, resetsAt: RESET },
          seven_day: { utilization: BELOW_WARNING },
          broken: {},
        },
      });

      expect(pinned.scheduleUpdate).toHaveBeenCalled();
      expect(limits.windows).toEqual({
        five_hour: { utilization: BELOW_WARNING, resetsAt: RESET },
        seven_day: { utilization: BELOW_WARNING, resetsAt: null },
      });
      expect(chat.say).not.toHaveBeenCalled();
    });

    it('warns once at 80% and once more at 90% of a window, quietly', () => {
      const event = (utilization: number) => ({
        status: 'allowed_warning',
        unifiedWindows: { five_hour: { utilization, resetsAt: RESET } },
      });

      limits.onRateLimit(event(FIRST_STEP));
      limits.onRateLimit(event(FIRST_STEP));
      expect(chat.say).toHaveBeenCalledTimes(1);
      expect(chat.say).toHaveBeenCalledWith(warning(FIRST_STEP, i18n.t(FIVE_HOUR), RESET), SILENT);

      limits.onRateLimit(event(SECOND_STEP));
      expect(chat.say).toHaveBeenCalledTimes(2);
      expect(chat.say).toHaveBeenLastCalledWith(
        warning(SECOND_STEP, i18n.t(FIVE_HOUR), RESET),
        SILENT
      );
    });

    it('used past the limit: the warning says 100% with the mark, at the same steps', () => {
      limits.onRateLimit({
        status: 'allowed_warning',
        unifiedWindows: { five_hour: { utilization: OVER_LIMIT, resetsAt: RESET } },
      });
      expect(chat.say).toHaveBeenCalledExactlyOnceWith(
        i18n.t('worker.limitWarning', {
          percent: '100%❗',
          limit: i18n.t(FIVE_HOUR),
          reset: text.resetText(RESET),
        }),
        SILENT
      );
    });

    it("the pinned status is redrawn at each window's reset (the old percent is not the new window's)", () => {
      limits.onRateLimit({
        unifiedWindows: {
          five_hour: { utilization: BELOW_WARNING, resetsAt: RESET },
          seven_day: { utilization: BELOW_WARNING, resetsAt: MONTH_RESET },
        },
      });
      pinned.scheduleUpdate.mockClear();

      vi.advanceTimersByTime((RESET - NOW_SECONDS) * MS_PER_SECOND - 1);
      expect(pinned.scheduleUpdate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(pinned.scheduleUpdate).toHaveBeenCalledTimes(1);

      // The far one: checked once a day until its reset, then nothing is left to wait for
      vi.advanceTimersByTime((MONTH_RESET - RESET) * MS_PER_SECOND);
      expect(pinned.scheduleUpdate.mock.calls.length).toBeLessThanOrEqual(MONTH_DAYS + 1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a new window period warns again', () => {
      limits.onRateLimit({ rateLimitType: 'seven_day', utilization: FIRST_STEP, resetsAt: RESET });
      limits.onRateLimit({
        rateLimitType: 'seven_day',
        utilization: FIRST_STEP,
        resetsAt: LATER_RESET,
      });

      expect(chat.say).toHaveBeenCalledTimes(2);
      expect(limits.windows.seven_day).toEqual({
        utilization: FIRST_STEP,
        resetsAt: LATER_RESET,
      });
    });

    it('an event with no window: only the pinned status', () => {
      limits.onRateLimit();

      expect(pinned.scheduleUpdate).toHaveBeenCalled();
      expect(limits.windows).toEqual({});
      expect(limits.limitInForce()).toBe(false);
    });
  });

  describe('the limit that refused a request', () => {
    it('rejected: in force until its reset, with no warning; the message names the limit and the reset', () => {
      limits.onRateLimit({
        status: 'rejected',
        rateLimitType: 'five_hour',
        utilization: 1,
        resetsAt: RESET,
      });

      expect(chat.say).not.toHaveBeenCalled();
      expect(limits.limitInForce()).toBe(true);
      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', {
          limit: ` (${i18n.t(FIVE_HOUR)})`,
          reset: resetText(RESET_WHEN, RESET_UNTIL),
        })
      );

      vi.setSystemTime(RESET * MS_PER_SECOND);

      expect(limits.limitInForce()).toBe(false);
      // Cleared: the message no longer names it
      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', { limit: '', reset: i18n.t('worker.resetUnknown') })
      );
    });

    it('rejected with no type or reset: in force until a request passes', () => {
      limits.onRateLimit({ status: 'rejected' });
      expect(limits.limitInForce()).toBe(true);
      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', { limit: '', reset: i18n.t('worker.resetUnknown') })
      );

      limits.onRateLimit({ status: 'allowed' });
      expect(limits.limitInForce()).toBe(false);
    });

    it('an event without a status leaves the block as it is', () => {
      limits.onRateLimit({ status: 'rejected', resetsAt: RESET });
      limits.onRateLimit({ rateLimitType: 'five_hour', utilization: BELOW_WARNING });

      expect(limits.limitInForce()).toBe(true);
    });
  });

  describe('a turn the limit refused', () => {
    it("the window and reset the event did not give come from Claude Code's text (the weekly limit)", () => {
      expect(limits.onRefusedTurn(WEEKLY_TEXT)).toBe(true);

      expect(limits.limitInForce()).toBe(true);
      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', {
          limit: ` (${i18n.t(CLAUDE_LIMITS.NAMES.seven_day)})`,
          reset: text.resetText(WEEKLY_RESET),
        })
      );
    });

    it("the event's window and reset win over the text's", () => {
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET });
      limits.onRefusedTurn(WEEKLY_TEXT);

      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', {
          limit: ` (${i18n.t(FIVE_HOUR)})`,
          reset: resetText(RESET_WHEN, RESET_UNTIL),
        })
      );
    });

    it('announced once per limit: later refusals stay quiet, a new limit is announced again', () => {
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET });

      expect(limits.onRefusedTurn('')).toBe(true);
      expect(limits.onRefusedTurn('')).toBe(false);

      vi.setSystemTime(RESET * MS_PER_SECOND);
      expect(limits.limitInForce()).toBe(false);
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: LATER_RESET });

      expect(limits.onRefusedTurn('')).toBe(true);
    });

    it('with background tasks running, the line says the worker sleeps and they stop with it', () => {
      limits.onRefusedTurn(WEEKLY_TEXT);
      state.backgroundTasks.set('t1', BACKGROUND_TASK);
      state.backgroundTasks.set('t2', BACKGROUND_TASK);

      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', {
          limit: ` (${i18n.t(CLAUDE_LIMITS.NAMES.seven_day)})`,
          reset: text.resetText(WEEKLY_RESET),
        }) + i18n.t('worker.limitSleep', { minutes: IDLE_MINUTES, count: 2 })
      );
    });

    it('limitedSince: from the first refused turn while the limit lasts, null once it has reset', () => {
      expect(limits.limitedSince()).toBeNull();
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET });
      // Known but no turn refused yet: no countdown
      expect(limits.limitedSince()).toBeNull();

      limits.onRefusedTurn('');
      vi.advanceTimersByTime(MS_PER_MINUTE);
      limits.onRefusedTurn('');

      expect(limits.limitedSince()).toBe(NOW);

      vi.setSystemTime(RESET * MS_PER_SECOND);
      expect(limits.limitedSince()).toBeNull();
    });

    it('a request that passes again ends the limit and its countdown', () => {
      limits.onRefusedTurn(WEEKLY_TEXT);
      limits.onRateLimit({ status: 'allowed' });

      expect(limits.limitInForce()).toBe(false);
      expect(limits.limitedSince()).toBeNull();
    });

    it("a reset known only from the text lasts a minute longer (the text's minute is cut down)", () => {
      limits.onRefusedTurn(WEEKLY_TEXT);
      vi.setSystemTime(WEEKLY_RESET * MS_PER_SECOND);
      expect(limits.limitInForce()).toBe(true);
      vi.setSystemTime((WEEKLY_RESET + 60) * MS_PER_SECOND);
      expect(limits.limitInForce()).toBe(false);
    });

    it("the refused request's exact reset (its synthetic message) replaces the text's", () => {
      limits.onRefusedTurn(WEEKLY_TEXT);
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: RESET });
      expect(limits.current()).toEqual({ type: 'seven_day', resetsAt: RESET });
      vi.setSystemTime(RESET * MS_PER_SECOND);
      expect(limits.current()).toBeNull();
    });

    it('restore: a limit an earlier run saw (the continuation record) is in force until its reset', () => {
      limits.restore({ type: 'five_hour', resetsAt: RESET });
      expect(limits.limitInForce()).toBe(true);
      expect(limits.limitedSince()).toBeNull();
      expect(limits.current()).toEqual({ type: 'five_hour', resetsAt: RESET });
    });

    it('sleepNotice: only with background tasks running', () => {
      expect(limits.sleepNotice()).toBe('');
      state.backgroundTasks.set('t1', BACKGROUND_TASK);
      expect(limits.sleepNotice()).toBe(
        i18n.t('worker.limitSleep', { minutes: IDLE_MINUTES, count: 1 })
      );
    });

    it('sleepNotice: none when the limit resets before the worker could sleep (sooner than the idle time)', () => {
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: SOON_RESET });
      limits.onRefusedTurn('');
      state.backgroundTasks.set('t1', BACKGROUND_TASK);

      expect(limits.sleepNotice()).toBe('');
      expect(limits.sleepNotice({ continuing: true })).toBe('');
      expect(limits.limitMessage()).toBe(
        i18n.t('worker.limitReached', {
          limit: ` (${i18n.t(FIVE_HOUR)})`,
          reset: text.resetText(SOON_RESET),
        })
      );
    });

    it('sleepNotice: a reset later than the idle time, worded for whether the work continues by itself', () => {
      limits.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET });
      limits.onRefusedTurn('');
      state.backgroundTasks.set('t1', BACKGROUND_TASK);

      expect(limits.sleepNotice()).toBe(
        i18n.t('worker.limitSleep', { minutes: IDLE_MINUTES, count: 1 })
      );
      expect(limits.sleepNotice({ continuing: true })).toBe(
        i18n.t('worker.limitSleepContinuing', { minutes: IDLE_MINUTES, count: 1 })
      );
    });

    it('sleepNotice: a reset exactly at the idle time is no later: no notice', () => {
      limits.onRateLimit({
        status: 'rejected',
        rateLimitType: 'five_hour',
        resetsAt: NOW_SECONDS + IDLE_SECONDS,
      });
      state.backgroundTasks.set('t1', BACKGROUND_TASK);

      expect(limits.sleepNotice({ continuing: true })).toBe('');
    });
  });

  describe('planWindows', () => {
    it('the windows of the last event, once there are any', async () => {
      limits.onRateLimit({ rateLimitType: 'five_hour', utilization: BELOW_WARNING });

      expect(await limits.planWindows()).toEqual(limits.windows);
      expect(
        session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
      ).not.toHaveBeenCalled();
    });

    it("before the first event: the SDK's usage data (percent to a fraction, ISO reset to seconds)", async () => {
      const resetIso = new Date(RESET * MS_PER_SECOND).toISOString();
      session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET.mockResolvedValue({
        rate_limits: {
          five_hour: { utilization: FIRST_STEP * PERCENT, resets_at: resetIso },
          seven_day: { utilization: BELOW_WARNING * PERCENT },
        },
      } as never);

      expect(await limits.planWindows()).toEqual({
        five_hour: { utilization: FIRST_STEP, resetsAt: RESET },
        seven_day: { utilization: BELOW_WARNING, resetsAt: null },
      });
    });

    it('reset since the last event: the old figures are gone, the usage data is asked again', async () => {
      limits.onRateLimit({
        rateLimitType: 'five_hour',
        utilization: OVER_LIMIT,
        resetsAt: SOON_RESET,
      });
      vi.setSystemTime(SOON_RESET * MS_PER_SECOND);
      session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET.mockResolvedValue({
        rate_limits: { five_hour: { utilization: 1, resets_at: new Date(0).toISOString() } },
      } as never);

      expect(await limits.planWindows()).toEqual({});
    });

    it('no usage data (no session, or no profile scope): none', async () => {
      state.session = null;

      expect(await limits.planWindows()).toEqual({});
    });
  });
});
