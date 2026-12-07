import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

/**
 * Files run in parallel, each in its own fork: the unit tests share nothing, and each integration scenario has its own
 * world (a temporary root, its own lane process, no global state). The integration files mostly wait on their lane
 * processes, so there are at least MIN_WORKERS even on a two-core machine (Vitest's default is one fewer than the cores).
 */
const MIN_WORKERS = 2;
/** Integration scenarios of a file running at once (describe.concurrent): each is a lane process that mostly waits. */
const SCENARIOS_AT_ONCE = 3;

/**
 * Coverage of src/ by the unit tests (the integration tests run the bundles in their own processes, so they do not count
 * here): today's level, rounded down a little. Raise it as tests are added; never lower it to make a change pass.
 */
const COVERAGE_THRESHOLDS = { lines: 74, branches: 71, functions: 73, statements: 73 };

/** Vitest for the TypeScript code (src/) and the integration tests (tests/). */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/__tests__/**/*.test.ts', 'tests/**/*.test.ts'],
    pool: 'forks',
    maxWorkers: Math.max(MIN_WORKERS, availableParallelism()),
    maxConcurrency: SCENARIOS_AT_ONCE,
    // Integration tests start real processes: generous timeouts
    testTimeout: 60_000,
    hookTimeout: 60_000,
    tags: [
      {
        // tests/clock.ts TIME_OF_DAY_TAG (an unknown tag fails the run: strictTags)
        name: 'time-of-day',
        description:
          'An integration scenario whose record depends on the time of day: `npm run test:time-of-day` replays it at the late-evening clock (tests/README.md, "The clock")',
      },
    ],
    // `npm test` (CI) runs with --coverage: the thresholds below fail it when coverage drops
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', 'src/test-utils/**'],
      reporter: ['text-summary'],
      thresholds: COVERAGE_THRESHOLDS,
    },
  },
});
