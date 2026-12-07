import { mock, type MockProxy } from 'vitest-mock-extended';
import type { ChatNotifier } from '../../ChatNotifier';
import type { Clock } from '../../Clock';
import type { Metrics } from '../../Metrics';
import type { TelegramOutage } from '../../TelegramOutage';

/** The FailureReporter's dependencies as mocks, with a settable clock. */
export interface FailureReporterMocks {
  metrics: MockProxy<Metrics>;
  chat: MockProxy<ChatNotifier>;
  clock: MockProxy<Clock>;
  outage: MockProxy<TelegramOutage>;
  /** Set the clock's now(). */
  at(ms: number): void;
}

export function createFailureReporterMocks(): FailureReporterMocks {
  const metrics = mock<Metrics>();
  const chat = mock<ChatNotifier>();
  chat.notify.mockResolvedValue(undefined);
  const clock = mock<Clock>();
  let now = 0;
  clock.now.mockImplementation(() => now);
  return {
    metrics,
    chat,
    clock,
    outage: mock<TelegramOutage>(),
    at: (ms) => {
      now = ms;
    },
  };
}
