/** Ported from telegram-timeout.test.mjs (expectations unchanged): a stalled call is cut by its timeout and retried. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramClient } from '../TelegramClient';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { HttpClient } from '../../../core/HttpClient';
import { TelegramGate } from '../../../core/TelegramGate';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { TimeoutError } from '../../../errors/TimeoutError';
import type { Logger } from '../../../core/Logger';
import {
  createMockLogger,
  createMockLoggerFactory,
  createTestContainer,
} from '../../../test-utils';
import type { MockProxy } from 'vitest-mock-extended';
import { createInstantClock } from '../../__tests__/__mocks__/clock.mock';

const CALL_TIMEOUT_MS = 50;
const NOT_STUCK_MS = 2000;
const START = 1_000_000;

describe('TelegramClient: timeouts', () => {
  let telegram: TelegramClient;
  let logger: MockProxy<Logger>;

  beforeEach(() => {
    logger = createMockLogger();
    const container = createTestContainer();
    container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
    container
      .bind(Config)
      .toInstance(new Config({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }));
    container.bind(Clock).toInstance(createInstantClock(START));
    container.bind(HttpClient).toSelf();
    container.bind(TelegramGate).toSelf();
    container.bind(TelegramClient).toSelf();
    telegram = container.get<TelegramClient>(TelegramClient);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a stalled call is cut by its timeout and retried; each failed attempt is logged', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        calls++;
        const signal = init.signal as AbortSignal;
        if (calls === 1)
          // The first attempt hangs (a stalled connection) until its signal aborts it
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))
          );
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, result: { file_path: 'x' } }))
        );
      })
    );
    const started = Date.now();
    const result = await telegram.call<{ file_path: string }>(
      'getFile',
      { file_id: 'f' },
      { timeoutMs: CALL_TIMEOUT_MS }
    );
    expect(result.file_path).toBe('x');
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(NOT_STUCK_MS);
    expect(logger.warn).toHaveBeenCalledWith(
      'retrying',
      expect.objectContaining({
        service: 'Telegram',
        operation: 'getFile',
        attempt: 1,
        error: expect.any(TimeoutError),
      })
    );
  });
});
