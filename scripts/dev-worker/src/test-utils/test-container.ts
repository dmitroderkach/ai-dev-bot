import { vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Container } from '../di/container.js';
import type { Logger } from '../core/Logger.js';
import { LoggerFactory } from '../core/LoggerFactory.js';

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
 * An empty test container with only a mock LoggerFactory. Each test binds the class under test (.toSelf()) and its
 * dependencies (.toInstance(mock)).
 */
export function createTestContainer(): Container {
  const container = new Container();
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory());
  return container;
}

/** Restore real timers after a test that used fake ones. */
export function useRealTimers(): void {
  vi.useRealTimers();
}
