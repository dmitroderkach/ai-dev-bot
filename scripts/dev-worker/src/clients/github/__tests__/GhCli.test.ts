import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GhCli } from '../GhCli';
import { GITHUB } from '../../../constants/github';
import { GitHubApiError } from '../../../errors/GitHubApiError';
import { createTestContainer } from '../../../test-utils';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

describe('GhCli', () => {
  let gh: GhCli;

  beforeEach(() => {
    execFile.mockReset();
    const container = createTestContainer();
    container.bind(GhCli).toSelf();
    gh = container.get<GhCli>(GhCli);
  });

  it('runs gh with arguments (no shell) and bounded time and output', async () => {
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, 'out', ''));
    await expect(gh.run(['pr', 'view', '1'], {})).resolves.toEqual({ stdout: 'out', stderr: '' });
    expect(execFile).toHaveBeenCalledWith(
      'gh',
      ['pr', 'view', '1'],
      expect.objectContaining({ timeout: GITHUB.GH_TIMEOUT_MS, maxBuffer: GITHUB.GH_MAX_BUFFER }),
      expect.any(Function)
    );
  });

  it('throws GitHubApiError with gh message on a failure', async () => {
    execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(Object.assign(new Error('exit 1'), { stderr: 'not found\n' }), '', 'not found\n')
    );
    const error = await gh.run(['pr', 'view', '9'], {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect((error as Error).message).toContain('not found');
  });
});
