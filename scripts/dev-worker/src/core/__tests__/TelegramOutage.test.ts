import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { FAILURES } from '../../constants/failures';
import { TELEGRAM } from '../../constants/telegram';
import { HttpError } from '../../errors/HttpError';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { TimeoutError } from '../../errors/TimeoutError';
import { Translator } from '../../i18n/Translator';
import { createTestContainer } from '../../test-utils';
import { ChatNotifier } from '../ChatNotifier';
import { Clock } from '../Clock';
import { Metrics } from '../Metrics';
import { TelegramGate } from '../TelegramGate';
import { TelegramOutage } from '../TelegramOutage';
import { createInstantClock } from './__mocks__/clock.mock';

const START = Date.parse('2026-12-07T01:12:00Z');
const MS_PER_MINUTE = 60_000;
const OUTAGE_MINUTES = 8;
const BAD_REQUEST = 400;
const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;
const FIRST_ANSWER = 'The release notes are ready.';
const SECOND_ANSWER = 'CI is green.';

/** A send that timed out on every attempt (Telegram unavailable). */
const timedOut = () =>
  new TelegramApiError(
    'Telegram sendMessage: no answer',
    'sendMessage',
    ATTEMPTS,
    new TimeoutError('no answer', TIMEOUT_MS, ATTEMPTS)
  );

describe('TelegramOutage', () => {
  let clock: MockProxy<Clock>;
  let gate: TelegramGate;
  let chat: MockProxy<ChatNotifier>;
  let metrics: MockProxy<Metrics>;
  let outage: TelegramOutage;
  let i18n: Translator;

  beforeEach(() => {
    clock = createInstantClock(START);
    chat = mock<ChatNotifier>();
    chat.notify.mockResolvedValue(undefined);
    metrics = mock<Metrics>();
    const container = createTestContainer();
    container.bind(Clock).toInstance(clock);
    container.bind(TelegramGate).toSelf();
    container.bind(ChatNotifier).toInstance(chat);
    container.bind(Metrics).toInstance(metrics);
    container.bind(TelegramOutage).toSelf();
    gate = container.get(TelegramGate);
    outage = container.get(TelegramOutage);
    i18n = container.get(Translator);
  });

  /** Telegram answers a call again after `minutes`. */
  const recoverAfter = async (minutes: number): Promise<void> => {
    clock.now.mockReturnValue(START + minutes * MS_PER_MINUTE);
    gate.answered();
    await outage.settled();
  };
  const lines = (): unknown[] => chat.notify.mock.calls.map(([line]) => line);

  it('the failures of one outage: nothing while it lasts, one line with the count once Telegram answers', async () => {
    gate.failed();
    outage.count();
    outage.count();
    outage.count();
    await outage.settled();
    expect(chat.notify).not.toHaveBeenCalled();

    await recoverAfter(OUTAGE_MINUTES);
    gate.answered();
    await outage.settled();

    expect(lines()).toEqual([
      i18n.t('failure.telegramOutage', { minutes: OUTAGE_MINUTES, count: 3 }),
    ]);
  });

  it('in the chat language', async () => {
    i18n.setLanguage('uk');
    gate.failed();
    outage.count();
    await recoverAfter(OUTAGE_MINUTES);
    expect(lines()[0]).toMatch(/^⚠️ Telegram був недоступний близько 8 хв \(збоїв за цей час: 1\)/);
  });

  it('kept answers follow the line, in order; beyond HELD_ANSWERS_MAX the oldest are dropped and counted', async () => {
    gate.failed();
    const answers = Array.from(
      { length: TELEGRAM.HELD_ANSWERS_MAX + 1 },
      (_, i) => `answer ${i + 1}`
    );
    for (const answer of answers) {
      outage.hold(answer);
      outage.count();
    }
    expect(outage.pending).toBe(TELEGRAM.HELD_ANSWERS_MAX);

    await recoverAfter(1);

    expect(lines()).toEqual([
      i18n.t('failure.telegramOutage', { minutes: 1, count: answers.length }) +
        i18n.t('failure.telegramHeld', { count: TELEGRAM.HELD_ANSWERS_MAX }) +
        i18n.t('failure.telegramDropped', { count: 1 }),
      ...answers.slice(1),
    ]);
    expect(outage.pending).toBe(0);
  });

  it('Telegram answered another call meanwhile: told at once', async () => {
    outage.hold(FIRST_ANSWER);
    outage.count();
    await outage.settled();
    expect(lines()).toEqual([
      i18n.t('failure.telegramOutage', { minutes: 1, count: 1 }) +
        i18n.t('failure.telegramHeld', { count: 1 }),
      FIRST_ANSWER,
    ]);
  });

  it('unavailable again while telling: everything waits for the next recovery, told once then', async () => {
    gate.failed();
    outage.hold(FIRST_ANSWER);
    outage.hold(SECOND_ANSWER);
    outage.count();
    chat.notify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(timedOut());
    await recoverAfter(1);
    expect(outage.pending).toBe(2);

    gate.failed();
    await recoverAfter(2);

    expect(lines().slice(2)).toEqual([
      i18n.t('failure.telegramOutage', { minutes: 2, count: 2 }) +
        i18n.t('failure.telegramHeld', { count: 2 }),
      FIRST_ANSWER,
      SECOND_ANSWER,
    ]);
    expect(outage.pending).toBe(0);
  });

  it('a refusal of the line (Telegram answered): logged and counted, not tried again', async () => {
    gate.failed();
    outage.hold(FIRST_ANSWER);
    chat.notify.mockRejectedValueOnce(
      new TelegramApiError(
        'Telegram sendMessage: 400 Bad Request',
        'sendMessage',
        1,
        new HttpError('HTTP 400', BAD_REQUEST, '', 1)
      )
    );
    await recoverAfter(1);
    gate.failed();
    await recoverAfter(2);

    expect(chat.notify).toHaveBeenCalledTimes(1);
    expect(metrics.countError).toHaveBeenCalledWith(FAILURES.TELEGRAM_SERVICE, 'heldAnswers');
    expect(outage.pending).toBe(0);
  });
});
