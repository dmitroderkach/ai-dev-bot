import { beforeEach, describe, expect, it } from 'vitest';
import { FailureReporter } from '../FailureReporter';
import { ChatNotifier } from '../ChatNotifier';
import { Clock } from '../Clock';
import { Metrics } from '../Metrics';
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
