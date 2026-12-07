import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALLBACK_PREFIX } from '../../../constants/chat';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { Translator } from '../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { prefixCallbacks, stripCallbackPrefix } from '../../../utils/fast-lane/FastLaneCallbacks';
import { parseCallback } from '../../../utils/telegram/TelegramFormat';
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

    it('continueLine: the steps made (plural forms) or the request; it continues by itself after the reset', () => {
      expect(text.continueLine(1, FIVE_HOUR_RESET)).toBe(
        '\n⏯ The task stopped after 1 step; it continues by itself after the reset (at 02:00). Your messages until then are queued and go to Claude with it.'
      );
      expect(text.continueLine(0, WEEKLY_RESET)).toBe(
        '\n⏯ Your request goes to Claude by itself after the reset (at Thu 09:00). Your messages until then are queued and go with it.'
      );
      i18n.setLanguage('uk');
      expect(text.continueLine(5, FIVE_HOUR_RESET)).toBe(
        '\n⏯ Задача зупинилась після 5 кроків; вона продовжиться сама після скидання (о 02:00). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.'
      );
      expect(text.continueLine(0, WEEKLY_RESET)).toBe(
        '\n⏯ Твій запит сам піде до Claude після скидання (о чт 09:00). Твої повідомлення до того часу стануть у чергу й підуть разом із ним.'
      );
      i18n.setLanguage('pl');
      expect(text.continueLine(2, FIVE_HOUR_RESET)).toBe(
        '\n⏯ Zadanie zatrzymało się po 2 krokach; będzie kontynuowane samo po resecie (o 02:00). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.'
      );
    });

    it("continuationLine: \"✖️ Don't continue\" with the fast lane's data, the same whichever lane's chat sends it", () => {
      const line = text.continuationLine(
        { type: 'five_hour', resetsAt: FIVE_HOUR_RESET },
        2,
        FIVE_HOUR_RESET
      );
      const data = `${CALLBACK_PREFIX}${LIMIT_CONTINUATION.CALLBACK}:${FIVE_HOUR_RESET}`;

      expect(line.keyboard.inline_keyboard).toEqual([
        [{ text: "✖️ Don't continue", callback_data: data }],
      ]);
      // The fast lane's chat prefixes what it sends: the line keeps its one prefix (dev-bot routes it to the fast lane)
      expect(prefixCallbacks(line.keyboard)).toEqual(line.keyboard);
      expect(parseCallback(stripCallbackPrefix(data))).toEqual({
        kind: LIMIT_CONTINUATION.CALLBACK,
        id: String(FIVE_HOUR_RESET),
        value: '',
      });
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
