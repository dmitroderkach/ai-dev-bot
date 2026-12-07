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

    it('the task continues by itself: no "write after that" (its own line says when)', () => {
      expect(
        text.refusedLine({ type: 'five_hour', resetsAt: FIVE_HOUR_RESET }, { continuing: true })
      ).toBe(
        '⛔ Claude limit reached (5-hour), resets Mon 02:00 (in 49m). The bot commands (/context, /background, /mode …) work now too.'
      );
    });

    it('unknown window and reset: a neutral line without a window name', () => {
      expect(text.refusedLine({ type: null, resetsAt: null })).toBe(
        i18n.t('worker.limitReached', { limit: '', reset: i18n.t('worker.resetUnknown') })
      );
      expect(text.refusedLine(null)).toBe(text.refusedLine({ type: null, resetsAt: null }));
    });
  });

  describe('the interrupted task that continues by itself', () => {
    /** One minute after the 5-hour reset: Monday 02:01 in Kyiv (the owner's today). */
    const CONTINUE_AT = FIVE_HOUR_RESET + 60;
    /** The weekly one's: Thursday 09:01 in Kyiv. */
    const WEEKLY_CONTINUE_AT = WEEKLY_RESET + 60;

    it("atText: the time today in the owner's zone, the weekday on another day", () => {
      expect(text.atText(CONTINUE_AT)).toBe('02:01');
      expect(text.atText(WEEKLY_CONTINUE_AT)).toBe('Thu 09:01');
    });

    it('continueLine: the steps made (plural forms) or the request; the time', () => {
      expect(text.continueLine(1, CONTINUE_AT)).toBe(
        "\n⏯ The task stopped after 1 step; I'll continue it at 02:01. Your messages until then are queued and go to Claude with it."
      );
      expect(text.continueLine(0, WEEKLY_CONTINUE_AT)).toBe(
        "\n⏯ I'll pass your request to Claude at Thu 09:01. Your messages until then are queued and go with it."
      );
      i18n.setLanguage('uk');
      expect(text.continueLine(5, CONTINUE_AT)).toBe(
        '\n⏯ Задача зупинилась після 5 кроків; продовжу її о 02:01. Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.'
      );
      i18n.setLanguage('pl');
      expect(text.continueLine(2, CONTINUE_AT)).toBe(
        '\n⏯ Zadanie zatrzymało się po 2 krokach; dokończę je o 02:01. Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.'
      );
    });

    it('queuedLine and cancelledLine', () => {
      expect(text.queuedLine(CONTINUE_AT)).toBe('📥 Queued: it goes to Claude at 02:01.');
      expect(text.cancelledLine(0)).toBe(
        "✖️ The interrupted task won't continue by itself; write to Claude after the reset."
      );
      expect(text.cancelledLine(2)).toBe(
        "✖️ The interrupted task won't continue by itself, and your queued messages (2) are dropped; write to Claude after the reset."
      );
      i18n.setLanguage('uk');
      expect(text.queuedLine(CONTINUE_AT)).toBe('📥 У черзі: піде до Claude о 02:01.');
      expect(text.cancelledLine(1)).toBe(
        '✖️ Перервана задача сама не продовжиться, а твоє повідомлення з черги (1) скасовано; напиши Claude після скидання.'
      );
    });
  });
});
