import { defineConfig } from 'vitest/config';

/**
 * Vitest for the TypeScript code (src/) and the golden scenarios (golden/). The older node:test suites
 * (*.test.mjs) keep running through `npm test` at the repository root until their code moves to src/.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/__tests__/**/*.test.{ts,js}', 'golden/**/*.test.ts'],
    // Golden scenarios start real processes: one file at a time, generous timeouts
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
