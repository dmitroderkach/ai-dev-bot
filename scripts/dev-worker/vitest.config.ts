import { defineConfig } from 'vitest/config';

/** Vitest for the TypeScript code (src/) and the integration tests (tests/). */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/__tests__/**/*.test.ts', 'tests/**/*.test.ts'],
    // Integration tests start real processes: one file at a time, generous timeouts
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
