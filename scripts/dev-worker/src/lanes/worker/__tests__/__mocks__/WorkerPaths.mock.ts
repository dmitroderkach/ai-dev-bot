import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { stubProjectEnv } from '../../../../test-utils';
import { WorkerPaths } from '../../session/WorkerPaths';

/** Claude's Linux user in the tests (nothing runs as it: the commands are mocked). */
export const TEST_CLAUDE_USER = 'claude-test';
/** The state bucket of the tests. */
export const TEST_BUCKET = 'test-state-bucket';
/** The AWS region of the tests. */
export const TEST_REGION = 'eu-west-1';

/** A fresh temporary directory as Claude's home (CLAUDE_USER / CLAUDE_HOME stubbed: undo with vi.unstubAllEnvs()). */
export function stubClaudeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'claude-home-'));
  stubProjectEnv();
  vi.stubEnv('CLAUDE_USER', TEST_CLAUDE_USER);
  vi.stubEnv('CLAUDE_HOME', home);
  return home;
}

/** Bind the Config and a real WorkerPaths under a temporary Claude home; the paths. */
export function bindWorkerPaths(container: Container): WorkerPaths {
  stubClaudeHome();
  container
    .bind(Config)
    .toInstance(new Config({ STATE_BUCKET: TEST_BUCKET, AWS_REGION: TEST_REGION }));
  container.bind(WorkerPaths).toSelf();
  return container.get(WorkerPaths);
}
