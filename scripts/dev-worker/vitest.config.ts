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
  },
});
