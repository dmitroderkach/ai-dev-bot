/** Cases of the worker's progress record and liveness (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'vitest';
import { must } from '../../../test-utils';
import { stubProjectEnv } from '../../../test-utils/project-env';
import {
  progressRecord,
  RUNNING_STALE_MS,
  STARTING_STALE_MS,
  waitingOn,
  workerLiveness,
  workerReachable,
  workerStateLine,
} from '../ProgressRecord';
import { localNow } from '../../settings/TimeZones';

beforeEach(() => stubProjectEnv());

test('progressRecord: request, step and tasks while a turn runs, clipped', () => {
  const NOW = new Date('2026-11-16T10:00:00Z');
  const SINCE = Date.parse('2026-11-16T09:59:00Z');
  const record = progressRecord({
    purpose: 'x'.repeat(5000),
    step: 'Bash: npm test',
    steps: 7,
    backgroundTasks: [{ type: 'bash', description: 'Wait for CI', since: SINCE }],
    lastAnswerAt: '2026-11-16T09:58:00.000Z',
    turnActive: true,
    now: NOW,
  });
  assert.equal(record.updatedAt, NOW.toISOString());
  assert.equal(record.worker, 'running');
  assert.equal(record.turnActive, true);
  assert.equal(record.awaitingAnswer, false);
  assert.equal(must(record.purpose).length, 1000);
  assert.equal(record.step, 'Bash: npm test');
  assert.equal(record.steps, 7);
  assert.deepEqual(record.backgroundTasks, [
    { type: 'bash', description: 'Wait for CI', since: new Date(SINCE).toISOString() },
  ]);
  assert.ok(JSON.stringify(record).length < 4096);
});

test('progressRecord: between turns only the background tasks and the last answer', () => {
  const record = progressRecord({
    purpose: 'old request',
    step: 'old step',
    steps: 3,
    backgroundTasks: [],
    lastAnswerAt: '2026-11-16T09:58:00.000Z',
    turnActive: false,
  });
  assert.equal(record.purpose, null);
  assert.equal(record.step, null);
  assert.equal(record.steps, 0);
  assert.deepEqual(record.backgroundTasks, []);
  assert.equal(record.lastAnswerAt, '2026-11-16T09:58:00.000Z');
});

test('progressRecord: the worker state and waiting for the owner (only within a turn)', () => {
  const base = { backgroundTasks: [], lastAnswerAt: null };
  assert.equal(progressRecord({ ...base, worker: 'stopped' }).worker, 'stopped');
  assert.equal(progressRecord({ ...base, worker: 'starting' }).worker, 'starting');
  assert.equal(progressRecord({ ...base, worker: 'bogus' as never }).worker, 'running');
  assert.equal(
    progressRecord({ ...base, turnActive: true, awaitingAnswer: true }).awaitingAnswer,
    true
  );
  assert.equal(
    progressRecord({ ...base, turnActive: false, awaitingAnswer: true }).awaitingAnswer,
    false
  );
});

test('progressRecord: background task ids and the PRs / runs the worker waits on', () => {
  const record = progressRecord({
    turnActive: false,
    backgroundTasks: [
      {
        id: 'b7x2k',
        type: 'bash',
        description:
          'Wait for the checks of https://github.com/example-owner/example-project/pull/263',
        command: 'gh pr checks 263 --watch',
        since: 0,
      },
      { id: 'bad id!', type: 'bash', description: 'gh run watch 43913671345', since: 0 },
      {
        type: 'agent',
        description: 'Review',
        command:
          'see https://github.com/example-owner/example-project/actions/runs/123 and gh pr view #262',
        since: 0,
      },
    ],
  });
  assert.deepEqual(
    must(record.backgroundTasks).map((task) => task.id),
    ['b7x2k', undefined, undefined]
  );
  assert.ok(!('command' in must(record.backgroundTasks)[0]), 'commands stay out of the record');
  assert.deepEqual(record.waitingOn, [
    { kind: 'pr', id: '263', url: 'https://github.com/example-owner/example-project/pull/263' },
    {
      kind: 'run',
      id: '43913671345',
      url: 'https://github.com/example-owner/example-project/actions/runs/43913671345',
    },
    {
      kind: 'run',
      id: '123',
      url: 'https://github.com/example-owner/example-project/actions/runs/123',
    },
    { kind: 'pr', id: '262', url: 'https://github.com/example-owner/example-project/pull/262' },
  ]);
  assert.deepEqual(progressRecord({ turnActive: false }).waitingOn, []);
});

test('waitingOn: deduplicated and capped', () => {
  const tasks = Array.from({ length: 30 }, (_, i) => ({ description: `gh pr checks ${i % 15}` }));
  const found = waitingOn(tasks);
  assert.equal(found.length, 10);
  assert.equal(new Set(found.map((item) => item.id)).size, 10);
});

test('workerStateLine names the PRs / runs the worker waits on', () => {
  const now = Date.parse('2026-11-16T18:00:30Z');
  const line = workerStateLine(
    {
      updatedAt: '2026-11-16T18:00:00Z',
      worker: 'running',
      turnActive: false,
      backgroundTasks: [{ type: 'bash' }],
      waitingOn: [{ kind: 'pr', id: '263', url: 'https://github.com/o/r/pull/263' }],
    },
    now
  );
  assert.match(line, /waiting on PR https:\/\/github\.com\/o\/r\/pull\/263/);
  assert.doesNotMatch(
    workerStateLine({ worker: 'stopped', waitingOn: [{ kind: 'pr', url: 'u' } as never] }, now),
    /waiting on/
  );
});

test('workerStateLine: running and free, busy, starting and asleep read differently', () => {
  const now = Date.parse('2026-11-16T21:00:00Z');
  const at = new Date(now - 30_000).toISOString();
  assert.match(
    workerStateLine({ worker: 'running', turnActive: false, updatedAt: at }, now),
    /^Working worker: running \(record updated 30 s ago\); free, between turns\.$/
  );
  assert.match(
    workerStateLine({ worker: 'running', turnActive: true, purpose: 'fix CI', updatedAt: at }, now),
    /busy with a turn; request: "fix CI"/
  );
  // A starting or stopped worker is never called free
  assert.doesNotMatch(workerStateLine({ worker: 'starting', updatedAt: at }, now), /free/);
  assert.doesNotMatch(workerStateLine({ worker: 'stopped', updatedAt: at }, now), /free/);
});

test('workerLiveness: one rule for the age of the progress record (crashed, failed start, legacy)', () => {
  const now = Date.parse('2026-11-16T21:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(workerLiveness(null, now), 'stopped');
  assert.equal(
    workerLiveness({ worker: 'running', turnActive: true, updatedAt: ago(60_000) }, now),
    'busy'
  );
  assert.equal(workerLiveness({ worker: 'running', updatedAt: ago(60_000) }, now), 'running');
  assert.equal(
    workerLiveness(
      { worker: 'running', turnActive: true, updatedAt: ago(RUNNING_STALE_MS + 1) },
      now
    ),
    'stale'
  );
  assert.equal(workerLiveness({ worker: 'starting', updatedAt: ago(30_000) }, now), 'starting');
  assert.equal(
    workerLiveness({ worker: 'starting', updatedAt: ago(STARTING_STALE_MS + 1) }, now),
    'stale'
  );
  assert.equal(workerLiveness({ worker: 'stopped', updatedAt: ago(1000) }, now), 'stopped');
  assert.equal(workerLiveness({ updatedAt: ago(60_000) }, now), 'unknown');
  assert.equal(workerLiveness({ updatedAt: ago(60 * 60 * 1000) }, now), 'stopped');
  assert.equal(workerReachable({ worker: 'starting', updatedAt: ago(1000) }, now), true);
  assert.equal(
    workerReachable({ worker: 'running', updatedAt: ago(RUNNING_STALE_MS + 1) }, now),
    false
  );
  assert.equal(localNow(now, 'Europe/Warsaw'), 'Monday, 16 November 2026 at 22:00 (Europe/Warsaw)');
});
