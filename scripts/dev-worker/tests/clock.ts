/**
 * The time the scenarios run at (tests/README.md, "The clock"): a pinned instant, never the wall clock, so a record is
 * the same at any time of day, on any date, in summer or winter time. INTEGRATION_CLOCK picks one of CLOCKS; the
 * harness installs it in the test's process, and every lane process it starts counts from it too (fakes/clock.mjs).
 */

/**
 * The pinned instants. `morning` (the default): Monday 09:40 in the owner's zone (Europe/Warsaw, winter time), so a
 * plan limit's reset hours ahead is still today there ("at 11:00"). `late-evening`: Saturday 22:40 in the owner's zone
 * (summer time), the night the clocks go back: a reset hours ahead falls on the next day ("at Sun 00:00"), the weekly
 * one after the change. The time-of-day guard (`npm run test:time-of-day`) replays the tagged scenarios at it.
 */
export const CLOCKS = {
  morning: '2026-12-07T08:40:00Z',
  'late-evening': '2026-10-24T20:40:00Z',
} as const;
export type ClockName = keyof typeof CLOCKS;
export const DEFAULT_CLOCK: ClockName = 'morning';

/** The tag of the scenarios whose record depends on the time of day: the guard replays them at another clock. */
export const TIME_OF_DAY_TAG = 'time-of-day';

function clockName(value: string | undefined): ClockName {
  if (!value) return DEFAULT_CLOCK;
  if (Object.hasOwn(CLOCKS, value)) return value as ClockName;
  throw new Error(
    `integration: unknown INTEGRATION_CLOCK ${value} (${Object.keys(CLOCKS).join(', ')})`
  );
}

export const CLOCK = clockName(process.env.INTEGRATION_CLOCK);

/**
 * The environment of the clock, the same for the test's process and the lanes it starts: the pinned instant now, at
 * the real moment this module loaded (one timeline for the whole test file).
 */
export const CLOCK_ENV = {
  INTEGRATION_NOW: CLOCKS[CLOCK],
  INTEGRATION_NOW_ORIGIN: String(Date.now()),
} as const;
