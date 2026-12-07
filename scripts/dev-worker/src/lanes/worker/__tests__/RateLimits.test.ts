import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../core/BestEffort';
import { LIMIT_NAMES } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/Chat';
import { OwnerTimeZone } from '../../../services/OwnerTimeZone';
import { PinnedStatus } from '../../../services/PinnedStatus';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { LIMIT_TEXT_RE, RateLimits, untilText } from '../RateLimits';
import { WorkerState } from '../WorkerState';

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
const FORTY_MINUTES = 40;
const LATER_RESET = RESET + MS_PER_SECOND;
const PERCENT = 100;
const BELOW_WARNING = 0.5;
const FIRST_STEP = 0.85;
const SECOND_STEP = 0.92;
const UNKNOWN_LIMIT = 'mystery_window';
const SILENT = { silent: true };

describe('RateLimits', () => {
  let state: WorkerState;
  let chat: MockProxy<Chat>;
  let pinned: MockProxy<PinnedStatus>;
  let bestEffort: MockProxy<BestEffort>;
  let session: MockProxy<Query>;
  let zone: OwnerTimeZone;
  let i18n: Translator;
  let limits: RateLimits;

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
    container.bind(RateLimits).toSelf();
    limits = container.get(RateLimits);
  });

  afterEach(useRealTimers);

  const resetText = (when: string, until: string) => i18n.t('worker.resetsAt', { when, until });
  const warning = (utilization: number, limit: string, resetsAt: number | null) =>
    i18n.t('worker.limitWarning', {
      percent: Math.round(utilization * PERCENT),
      limit,
      reset: limits.resetText(resetsAt),
    });

  describe('texts', () => {
    it('untilText: hours and minutes, minutes only, never negative', () => {
      expect(untilText(RESET, NOW)).toBe(RESET_UNTIL);
      expect(untilText(NOW_SECONDS + FORTY_MINUTES * 60, NOW)).toBe(`${FORTY_MINUTES}m`);
      expect(untilText(NOW_SECONDS - MS_PER_MINUTE, NOW)).toBe('0m');
    });

    it('LIMIT_TEXT_RE: the refusal texts of the plan limit', () => {
      expect(LIMIT_TEXT_RE.test('Claude AI usage limit reached|1700000000')).toBe(true);
      expect(LIMIT_TEXT_RE.test("You've hit your weekly limit")).toBe(true);
      expect(LIMIT_TEXT_RE.test('All good')).toBe(false);
    });

    it('limitName: a known window by its name, an unknown one as it is, none as the plan', () => {
      expect(limits.limitName('five_hour')).toBe(i18n.t(LIMIT_NAMES.five_hour));
      expect(limits.limitName(UNKNOWN_LIMIT)).toBe(UNKNOWN_LIMIT);
      expect(limits.limitName(null)).toBe(i18n.t('worker.limitPlan'));
    });

    it("resetText: the reset in the owner's zone and the time left; unknown without one", () => {
      expect(limits.resetText(RESET)).toBe(resetText(RESET_WHEN, RESET_UNTIL));
      expect(limits.resetText(null)).toBe(i18n.t('worker.resetUnknown'));
    });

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
      expect(chat.say).toHaveBeenCalledWith(
        warning(FIRST_STEP, i18n.t(LIMIT_NAMES.five_hour), RESET),
        SILENT
      );

      limits.onRateLimit(event(SECOND_STEP));
      expect(chat.say).toHaveBeenCalledTimes(2);
      expect(chat.say).toHaveBeenLastCalledWith(
        warning(SECOND_STEP, i18n.t(LIMIT_NAMES.five_hour), RESET),
        SILENT
      );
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
          limit: ` (${i18n.t(LIMIT_NAMES.five_hour)})`,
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

  describe('planWindows', () => {
    it('the windows of the last event, once there are any', async () => {
      limits.onRateLimit({ rateLimitType: 'five_hour', utilization: BELOW_WARNING });

      expect(await limits.planWindows()).toBe(limits.windows);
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

    it('no usage data (no session, or no profile scope): none', async () => {
      state.session = null;

      expect(await limits.planWindows()).toEqual({});
    });
  });
});
