import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Translator } from '../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { ClaudeLimitText } from '../ClaudeLimitText';
import { OwnerTimeZone } from '../OwnerTimeZone';

const MS_PER_SECOND = 1000;
/** Sunday 2026-12-06, 23:11 UTC: Monday 00:11 in Warsaw, 01:11 in Kyiv. */
const NOW = Date.parse('2026-12-06T23:11:00Z');
/** The 5-hour window resets in 49 minutes: Monday 02:00 in Kyiv. */
const FIVE_HOUR_RESET = Date.parse('2026-12-07T00:00:00Z') / MS_PER_SECOND;
/** The weekly window resets on Thursday 09:00 in Kyiv (79h49m from now). */
const WEEKLY_RESET = Date.parse('2026-12-10T07:00:00Z') / MS_PER_SECOND;
const KYIV = 'Europe/Kyiv';
const UNKNOWN_WINDOW = 'mystery_window';

describe('ClaudeLimitText', () => {
  let i18n: Translator;
  let zone: OwnerTimeZone;
  let text: ClaudeLimitText;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    container.bind(OwnerTimeZone).toSelf();
    container.bind(ClaudeLimitText).toSelf();
    i18n = container.get(Translator);
    zone = container.get(OwnerTimeZone);
    zone.set(KYIV);
    text = container.get(ClaudeLimitText);
  });

  afterEach(useRealTimers);

  it('limitName: a known window by its name, an unknown one as it is, none as the plan', () => {
    expect(text.limitName('five_hour')).toBe('5-hour');
    expect(text.limitName('seven_day')).toBe('weekly');
    expect(text.limitName(UNKNOWN_WINDOW)).toBe(UNKNOWN_WINDOW);
    expect(text.limitName(null)).toBe(i18n.t('worker.limitPlan'));
  });

  it("resetText: the reset in the owner's zone and the time left; unknown without one", () => {
    expect(text.resetText(FIVE_HOUR_RESET)).toBe('resets Mon 02:00 (in 49m)');
    expect(text.resetText(null)).toBe(i18n.t('worker.resetUnknown'));
  });

  describe('refusedLine', () => {
    it('the 5-hour limit, in English', () => {
      expect(text.refusedLine({ type: 'five_hour', resetsAt: FIVE_HOUR_RESET })).toBe(
        '⛔ Claude limit reached (5-hour), resets Mon 02:00 (in 49m). Write after that; the bot commands (/context, /background, /mode …) work now too.'
      );
    });

    it('the weekly limit, in English', () => {
      expect(text.refusedLine({ type: 'seven_day', resetsAt: WEEKLY_RESET })).toBe(
        '⛔ Claude limit reached (weekly), resets Thu 09:00 (in 79h49m). Write after that; the bot commands (/context, /background, /mode …) work now too.'
      );
    });

    it('both windows in Ukrainian', () => {
      i18n.setLanguage('uk');

      expect(text.refusedLine({ type: 'five_hour', resetsAt: FIVE_HOUR_RESET })).toBe(
        '⛔ Ліміт Claude вичерпано (5-годинний), скинеться пн 02:00 (через 49m). Напиши після цього; команди бота (/context, /background, /mode …) працюють і зараз.'
      );
      expect(text.refusedLine({ type: 'seven_day', resetsAt: WEEKLY_RESET })).toBe(
        '⛔ Ліміт Claude вичерпано (тижневий), скинеться чт 09:00 (через 79h49m). Напиши після цього; команди бота (/context, /background, /mode …) працюють і зараз.'
      );
    });

    it('unknown window and reset: a neutral line without a window name', () => {
      expect(text.refusedLine({ type: null, resetsAt: null })).toBe(
        i18n.t('worker.limitReached', { limit: '', reset: i18n.t('worker.resetUnknown') })
      );
      expect(text.refusedLine(null)).toBe(text.refusedLine({ type: null, resetsAt: null }));
    });
  });
});
