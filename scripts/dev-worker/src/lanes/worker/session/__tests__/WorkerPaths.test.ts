import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { createTestContainer, EXAMPLE_REPO, stubProjectEnv } from '../../../../test-utils';
import { WorkerPaths } from '../WorkerPaths';
import {
  stubClaudeHome,
  TEST_BUCKET,
  TEST_REGION,
} from '../../__tests__/__mocks__/WorkerPaths.mock';

const REPO_NAME = EXAMPLE_REPO.split('/')[1];
const DEFAULT_REGION = 'eu-central-1';
const ONCALL_WORKFLOW = 'nightly-oncall.yml';

describe('WorkerPaths', () => {
  let container: Container;

  beforeEach(() => {
    container = createTestContainer();
    container.bind(WorkerPaths).toSelf();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("with Claude's user: everything lives in Claude's home, the working copy named after the repository", () => {
    const home = stubClaudeHome();
    container
      .bind(Config)
      .toInstance(new Config({ STATE_BUCKET: TEST_BUCKET, AWS_REGION: TEST_REGION }));

    const paths = container.get<WorkerPaths>(WorkerPaths);

    expect(paths).toMatchObject({
      home,
      repo: EXAMPLE_REPO,
      repoDir: join(home, REPO_NAME),
      projectsDir: join(home, '.claude', 'projects'),
      claudePlansDir: join(home, '.claude', 'plans'),
      plansDir: join(home, 'plans'),
      inboxDir: join(home, 'inbox'),
      outboxSentDir: join(home, 'outbox', 'sent'),
      oncallDir: join(home, 'oncall'),
      bucket: TEST_BUCKET,
      region: TEST_REGION,
    });
    expect(paths.workspaceArchive.startsWith(paths.claudeTmp)).toBe(true);
    expect(paths.claudeTmp.startsWith(home)).toBe(true);
    expect(paths.claudeTmp.startsWith(paths.repoDir)).toBe(false);
  });

  it("without Claude's user: the current user's home, the default region, no bucket, the project's on-call workflow", () => {
    stubProjectEnv(EXAMPLE_REPO, { CLAUDE_USER: '', ONCALL_WORKFLOW });
    container.bind(Config).toInstance(new Config({}));

    const paths = container.get<WorkerPaths>(WorkerPaths);

    expect(paths.home).toBe(homedir());
    expect(paths.bucket).toBe('');
    expect(paths.region).toBe(DEFAULT_REGION);
    expect(paths.oncallWorkflow).toBe(ONCALL_WORKFLOW);
  });
});
