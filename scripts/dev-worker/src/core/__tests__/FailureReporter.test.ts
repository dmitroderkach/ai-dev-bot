import { beforeEach, describe, expect, it } from 'vitest';
import { FailureReporter } from '../FailureReporter';
import { ChatNotifier } from '../ChatNotifier';
import { Clock } from '../Clock';
import { Metrics } from '../Metrics';
import { TelegramOutage } from '../TelegramOutage';
import { HttpError } from '../../errors/HttpError';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { TimeoutError } from '../../errors/TimeoutError';
import { Translator } from '../../i18n/Translator';
import { FAILURES } from '../../constants/failures';
import type { Container } from '../../di/container';
import { createTestContainer } from '../../test-utils/index';
import {
  createFailureReporterMocks,
  type FailureReporterMocks,
} from './__mocks__/FailureReporter.mock';

const CRITICAL = {
  what: 'failure.handleMessage',
  service: 'S3',
  operation: 'putObject',
  error: new Error('boom'),
} as const;
const BEST_EFFORT = {
  reason: 'pinned status edit',
  service: 'S3',
  operation: 'getObject',
  error: new Error('slow'),
} as const;
const STEP_MS = 1000;
const BAD_GATEWAY = 502;
const BAD_REQUEST = 400;
const TIMEOUT_MS = 15_000;
/** A send that failed for good because Telegram was unavailable (a 502 through every attempt). */
const telegramDown = () =>
  new TelegramApiError(
    'Telegram sendMessage: HTTP 502',
    'sendMessage',
    3,
    new HttpError('HTTP 502', BAD_GATEWAY, '', 3)
  );

describe('FailureReporter', () => {
  let mocks: FailureReporterMocks;
  let reporter: FailureReporter;
  let container: Container;

  beforeEach(() => {
    mocks = createFailureReporterMocks();
    container = createTestContainer();
    container.bind(Metrics).toInstance(mocks.metrics);
    container.bind(ChatNotifier).toInstance(mocks.chat);
    container.bind(Clock).toInstance(mocks.clock);
    container.bind(TelegramOutage).toInstance(mocks.outage);
    container.bind(FailureReporter).toSelf();
    reporter = container.get<FailureReporter>(FailureReporter);
  });

  it('critical: one chat line, the metric', async () => {
    await reporter.critical(CRITICAL);
    expect(mocks.chat.notify).toHaveBeenCalledWith('⚠️ Failed: process a message (S3)');
    expect(mocks.metrics.countError).toHaveBeenCalledWith('S3', 'putObject');
  });

  it('critical: a repeat within the fold window is counted, not sent again', async () => {
    await reporter.critical(CRITICAL);
    mocks.at(FAILURES.FOLD_WINDOW_MS - STEP_MS);
    await reporter.critical(CRITICAL);
    expect(mocks.chat.notify).toHaveBeenCalledTimes(1);
    expect(mocks.metrics.countError).toHaveBeenCalledTimes(2);
    mocks.at(FAILURES.FOLD_WINDOW_MS + STEP_MS);
    await reporter.critical(CRITICAL);
    expect(mocks.chat.notify).toHaveBeenCalledTimes(2);
  });

  it('critical: the chat line is in the chat language', async () => {
    container.get<Translator>(Translator).setLanguage('uk');
    await reporter.critical(CRITICAL);
    expect(mocks.chat.notify).toHaveBeenCalledWith('⚠️ Не вдалося: обробити повідомлення (S3)');
  });

  it('critical: a Telegram failure never goes to the chat', async () => {
    await reporter.critical({ ...CRITICAL, service: FAILURES.TELEGRAM_SERVICE });
    expect(mocks.chat.notify).not.toHaveBeenCalled();
    expect(mocks.metrics.countError).toHaveBeenCalledWith(FAILURES.TELEGRAM_SERVICE, 'putObject');
  });

  it('critical, caused by Telegram being unavailable: counted for the outage line, not told as the action', async () => {
    await reporter.critical({
      what: 'failure.sessionMessage',
      service: 'Worker',
      operation: 'sessionMessage',
      error: telegramDown(),
    });
    await reporter.critical({
      what: 'failure.sessionMessage',
      service: 'Worker',
      operation: 'sessionMessage',
      error: new Error('wrapped', {
        cause: new TelegramApiError(
          'Telegram sendMessage: no answer',
          'sendMessage',
          3,
          new TimeoutError('no answer', TIMEOUT_MS, 3)
        ),
      }),
    });
    expect(mocks.chat.notify).not.toHaveBeenCalled();
    expect(mocks.outage.count).toHaveBeenCalledTimes(2);
    expect(mocks.metrics.countError).toHaveBeenCalledWith('Worker', 'sessionMessage');
  });

  it('critical, a refusal by Telegram (it answered): told as before, no outage', async () => {
    await reporter.critical({
      ...CRITICAL,
      service: 'Worker',
      error: new TelegramApiError(
        'Telegram sendMessage: 400 Bad Request: message is too long',
        'sendMessage',
        1,
        new HttpError('HTTP 400', BAD_REQUEST, '', 1)
      ),
    });
    expect(mocks.chat.notify).toHaveBeenCalledWith('⚠️ Failed: process a message (Worker)');
    expect(mocks.outage.count).not.toHaveBeenCalled();
  });

  it('reported in its own words, caused by Telegram: counted for the outage line too', () => {
    reporter.reported({ ...CRITICAL, error: telegramDown() });
    reporter.reported(CRITICAL);
    expect(mocks.outage.count).toHaveBeenCalledTimes(1);
  });

  it('caps the chat lines per window', async () => {
    for (let i = 0; i < FAILURES.CHAT_LINES_PER_WINDOW + 2; i++) {
      await reporter.critical({ ...CRITICAL, service: `service ${i}` });
    }
    expect(mocks.chat.notify).toHaveBeenCalledTimes(FAILURES.CHAT_LINES_PER_WINDOW);
  });

  it('a chat line that cannot be sent is counted as a Telegram failure, not reported again', async () => {
    mocks.chat.notify.mockRejectedValue(new Error('telegram down'));
    await reporter.critical(CRITICAL);
    expect(mocks.chat.notify).toHaveBeenCalledTimes(1);
    expect(mocks.metrics.countError).toHaveBeenCalledWith(FAILURES.TELEGRAM_SERVICE, 'notify');
  });

  it('best effort: logged and counted, no chat line below the threshold', async () => {
    for (let i = 0; i < FAILURES.DEGRADED_THRESHOLD - 1; i++)
      await reporter.bestEffortFailed(BEST_EFFORT);
    expect(mocks.chat.notify).not.toHaveBeenCalled();
    expect(mocks.metrics.countError).toHaveBeenCalledTimes(FAILURES.DEGRADED_THRESHOLD - 1);
  });

  it('best effort: one degraded line at the threshold within the window, then quiet', async () => {
    for (let i = 0; i < FAILURES.DEGRADED_THRESHOLD * 2; i++) {
      mocks.at(i * STEP_MS);
      await reporter.bestEffortFailed(BEST_EFFORT);
    }
    expect(mocks.chat.notify).toHaveBeenCalledTimes(1);
    expect(mocks.chat.notify).toHaveBeenCalledWith(
      '⚠️ Working with interruptions: pinned status edit (S3)'
    );
  });

  it('best effort: failures spread wider than the window never reach the chat', async () => {
    const spacing = FAILURES.DEGRADED_WINDOW_MS / (FAILURES.DEGRADED_THRESHOLD - 1) + STEP_MS;
    for (let i = 0; i < FAILURES.DEGRADED_THRESHOLD * 2; i++) {
      mocks.at(i * spacing);
      await reporter.bestEffortFailed(BEST_EFFORT);
    }
    expect(mocks.chat.notify).not.toHaveBeenCalled();
  });
});
