import { vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Container } from '../di/container';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';

/** A mock Logger (every method a no-op spy). */
export function createMockLogger(): MockProxy<Logger> {
  const logger = mock<Logger>();
  logger.withContext.mockReturnValue(logger);
  return logger;
}

/** A mock LoggerFactory returning the same mock logger for every scope. */
export function createMockLoggerFactory(logger: Logger = createMockLogger()): LoggerFactory {
  const factory = mock<LoggerFactory>();
  factory.create.mockImplementation(() => logger);
  return factory;
}

/**
 * A test container with a mock LoggerFactory and a real Translator (English, the default chat language). Each test
 * binds the class under test (.toSelf()) and its dependencies (.toInstance(mock)).
 */
export function createTestContainer(): Container {
  const container = new Container();
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory());
  container.bind(Translator).toSelf();
  return container;
}

/** Restore real timers after a test that used fake ones. */
export function useRealTimers(): void {
  vi.useRealTimers();
}
