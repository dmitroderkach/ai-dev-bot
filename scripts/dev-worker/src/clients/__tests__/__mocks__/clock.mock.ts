import { mock, type MockProxy } from 'vitest-mock-extended';
import { Clock } from '../../../core/Clock';

/** A Clock that never waits: sleep resolves at once and advances `now` by the time slept. */
export function createInstantClock(start: number): MockProxy<Clock> {
  let now = start;
  const clock = mock<Clock>();
  clock.now.mockImplementation(() => now);
  clock.date.mockImplementation(() => new Date(now));
  clock.sleep.mockImplementation(async (ms: number) => {
    now += ms;
  });
  return clock;
}
