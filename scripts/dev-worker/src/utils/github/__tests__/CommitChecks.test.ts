import { describe, expect, it } from 'vitest';
import { actionsChecks, commitChecks, type GitHubGet } from '../CommitChecks';

const REPO = 'example-owner/example-project';
const SHA = 'a'.repeat(40);
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;

class HttpFailure extends Error {
  constructor(public readonly status: number) {
    super(`HTTP ${status}`);
  }
}

interface Run {
  id: number;
  name: string;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
}

const run = (id: number, overrides: Partial<Run> = {}): Run => ({
  id,
  name: `ci-${id}`,
  path: '.github/workflows/ci.yml',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  ...overrides,
});

const job = (name: string, status = 'completed', conclusion: string | null = 'success') => ({
  name,
  status,
  conclusion,
});

/** GitHub with the check-runs API answering `checkRuns` (a status: closed) and the Actions API these runs and jobs. */
function github(
  checkRuns: number | object[],
  runs: Run[] = [],
  jobs: Record<number, object[]> = {}
): { get: GitHubGet; paths: string[] } {
  const paths: string[] = [];
  const get = (async (path: string) => {
    paths.push(path);
    if (path.includes('/check-runs')) {
      if (typeof checkRuns === 'number') throw new HttpFailure(checkRuns);
      return { check_runs: checkRuns };
    }
    if (path.includes('/actions/runs?head_sha=')) return { workflow_runs: runs };
    const id = Number(/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
    return { jobs: jobs[id] ?? [] };
  }) as GitHubGet;
  return { get, paths };
}

describe('CommitChecks', () => {
  it('the check runs where GitHub gives them (a public repository)', async () => {
    const { get, paths } = github([job('lint')]);
    expect(await commitChecks(get, REPO, SHA)).toEqual([job('lint')]);
    expect(paths.every((path) => path.includes('/check-runs'))).toBe(true);
  });

  it.each([FORBIDDEN, NOT_FOUND])(
    'check runs closed (HTTP %s): the jobs of the workflow runs',
    async (status) => {
      const { get } = github(status, [run(1)], {
        1: [job('lint'), job('tests', 'in_progress', null)],
      });
      expect(await commitChecks(get, REPO, SHA)).toEqual([
        job('lint'),
        job('tests', 'in_progress', null),
      ]);
    }
  );

  it('the latest attempt of each run: jobs are read with filter=latest', async () => {
    const { get, paths } = github(FORBIDDEN, [run(7)], {
      7: [job('tests', 'completed', 'failure')],
    });
    expect(await commitChecks(get, REPO, SHA)).toEqual([job('tests', 'completed', 'failure')]);
    expect(paths.some((path) => path.includes('/actions/runs/7/jobs?filter=latest'))).toBe(true);
  });

  it('a queued run without jobs is pending; a skipped one is skipped; none is none', async () => {
    const queued = github(FORBIDDEN, [run(2, { status: 'queued', conclusion: null })]);
    expect(await actionsChecks(queued.get, REPO, SHA)).toEqual([
      { name: 'ci-2', status: 'queued', conclusion: null },
    ]);
    const skipped = github(FORBIDDEN, [run(3, { conclusion: 'skipped' })]);
    expect((await actionsChecks(skipped.get, REPO, SHA))[0].conclusion).toBe('skipped');
    expect(await commitChecks(github(FORBIDDEN).get, REPO, SHA)).toEqual([]);
  });

  it('scheduled, dispatched and publish request runs test nothing of the commit', async () => {
    const { get } = github(
      FORBIDDEN,
      [
        run(1),
        run(2, { event: 'schedule' }),
        run(3, { event: 'workflow_dispatch' }),
        run(4, { path: '.github/workflows/dev-worker-publish.yml' }),
      ],
      { 1: [job('lint')], 2: [job('oncall')], 3: [job('update')], 4: [job('publish')] }
    );
    expect((await commitChecks(get, REPO, SHA)).map((check) => check.name)).toEqual(['lint']);
  });

  it('any other failure is not a closed API', async () => {
    await expect(commitChecks(github(SERVER_ERROR).get, REPO, SHA)).rejects.toThrow('HTTP 500');
  });
});
