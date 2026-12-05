import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Logger } from '../Logger.js';
import type { LogSink } from '../LogSink.js';
import { ExternalServiceError } from '../../errors/ExternalServiceError.js';

const SCOPE = 'TelegramClient';
const NOW = new Date('2026-12-05T12:00:00.000Z');
const ATTEMPTS = 3;

describe('Logger', () => {
  let sink: MockProxy<LogSink>;
  let logger: Logger;
  const lines = () => sink.write.mock.calls.map(([line]) => JSON.parse(line));

  beforeEach(() => {
    sink = mock<LogSink>();
    logger = new Logger(sink, SCOPE, {}, () => NOW);
  });

  it('writes one JSON line with time, level, scope and message', () => {
    logger.info('started', { port: 1 });
    expect(lines()).toEqual([
      { time: NOW.toISOString(), level: 'info', scope: SCOPE, msg: 'started', port: 1 },
    ]);
  });

  it('log is info, the other levels keep their names', () => {
    logger.log('a');
    logger.debug('b');
    logger.warn('c');
    logger.error('d');
    expect(lines().map((line) => line.level)).toEqual(['info', 'debug', 'warn', 'error']);
  });

  it('serializes an error with its service fields and causes', () => {
    const cause = new Error('socket hang up');
    logger.error(
      'failed',
      new ExternalServiceError('send failed', 'Telegram', 'sendMessage', ATTEMPTS, cause)
    );
    const [line] = lines();
    expect(line.error).toMatchObject({
      name: 'ExternalServiceError',
      message: 'send failed',
      service: 'Telegram',
      operation: 'sendMessage',
      attempts: ATTEMPTS,
      cause: { name: 'Error', message: 'socket hang up' },
    });
  });

  it('withContext adds fields to every line', () => {
    logger.withContext({ correlationId: 'm-1' }).warn('slow');
    expect(lines()[0]).toMatchObject({ correlationId: 'm-1', msg: 'slow' });
  });

  it('a scalar meta goes under meta', () => {
    logger.info('count', 2);
    expect(lines()[0].meta).toBe(2);
  });
});
