import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER,
  WORKER_KEYS,
  WORKSPACE_EXCLUDES,
  WORKSPACE_EXCLUDES_ANYWHERE,
} from '../../../../constants/worker';
import { createTestContainer, EXAMPLE_REPO, useRealTimers } from '../../../../test-utils';
import { NO_FOLLOW } from '../../isolation/IsolationRunner';
import { SessionPersistence } from '../SessionPersistence';
import {
  awsCalls,
  bindSessionPersistence,
  shellCalls,
  type SessionPersistenceMocks,
} from './__mocks__/SessionPersistence.mock';
import { TEST_BUCKET } from '../../__tests__/__mocks__/WorkerPaths.mock';

const NOW = new Date('2026-12-06T10:30:00.000Z');
const SESSION = 'session-1';
const PROJECT = '-home-claude-example-project';
const OTHER_PROJECT = '-tmp';
const MODEL = 'opus';
const S3 = `s3://${TEST_BUCKET}/`;
const TAR_CHANGED = { code: 1, stderr: 'tar: ./src: file changed as we read it\n' } as const;
const TAR_BROKEN = { code: 2, stderr: 'tar: cannot open' } as const;

const shellError = (fields: { code: number; stderr?: string }): Error =>
  Object.assign(new Error(`exit ${fields.code}`), fields);

describe('SessionPersistence', () => {
  let mocks: SessionPersistenceMocks;
  let persistence: SessionPersistence;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindSessionPersistence(container);
    persistence = container.get(SessionPersistence);
  });

  afterEach(() => {
    useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('restore', () => {
    const lists = (transcripts: string[], memory: string[]) =>
      mocks.store.list.mockImplementation(async (prefix) =>
        prefix === WORKER_KEYS.TRANSCRIPTS_PREFIX ? transcripts : memory
      );

    it("a saved session: meta, the working copy from S3, the session's transcript, each project's memory, the plans", async () => {
      const { paths } = mocks;
      const meta = { sessionId: SESSION, model: MODEL };
      mocks.store.getJson.mockResolvedValue(meta);
      mocks.store.exists.mockResolvedValue(true);
      lists(
        [
          `${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/other.jsonl`,
          `${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/${SESSION}.jsonl`,
        ],
        [
          WORKER_KEYS.MEMORY_PREFIX,
          `${WORKER_KEYS.MEMORY_PREFIX}${PROJECT}/MEMORY.md`,
          `${WORKER_KEYS.MEMORY_PREFIX}${PROJECT}/owner.md`,
        ]
      );
      mkdirSync(join(paths.repoDir, '.git'), { recursive: true });

      await expect(persistence.restore()).resolves.toEqual({ workspace: true });

      expect(mocks.state.meta).toEqual(meta);
      expect(mocks.store.getJson).toHaveBeenCalledWith(WORKER_KEYS.META);
      expect(mocks.store.exists).toHaveBeenCalledWith(WORKER_KEYS.WORKSPACE);
      expect(awsCalls(mocks, 's3', 'cp')).toEqual([
        ['s3', 'cp', `${S3}${WORKER_KEYS.WORKSPACE}`, paths.workspaceArchive, '--quiet'],
        [
          's3',
          'cp',
          `${S3}${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/${SESSION}.jsonl`,
          join(paths.projectsDir, PROJECT, `${SESSION}.jsonl`),
          '--quiet',
        ],
      ]);
      expect(shellCalls(mocks, 'tar')).toEqual([
        ['xzf', paths.workspaceArchive, '-C', paths.repoDir],
      ]);
      expect(shellCalls(mocks, 'git')).toEqual([
        ['-C', paths.repoDir, 'fetch', '--prune', 'origin'],
      ]);
      expect(mocks.isolation.claudeSh).toHaveBeenCalledWith(
        'npm',
        ['ci', '--no-audit', '--no-fund'],
        { cwd: paths.repoDir }
      );
      expect(awsCalls(mocks, 's3', 'sync')).toEqual(
        expect.arrayContaining([
          [
            's3',
            'sync',
            `${S3}${WORKER_KEYS.PROJECTS_PREFIX}`,
            paths.projectsDir,
            '--exclude',
            `*/${SESSION}.jsonl`,
            `--exclude=${PROJECT}/memory/*`,
            '--quiet',
          ],
          [
            's3',
            'sync',
            `${S3}${WORKER_KEYS.MEMORY_PREFIX}${PROJECT}/`,
            join(paths.projectsDir, PROJECT, 'memory'),
            '--quiet',
          ],
          ['s3', 'sync', `${S3}${WORKER_KEYS.PLANS_PREFIX}`, paths.plansDir, '--quiet'],
        ])
      );
      expect(awsCalls(mocks, 's3', 'sync')).toHaveLength(3);
      expect(mocks.state.memoryRestored).toBe(true);
      expect(mocks.state.plansRestored).toBe(true);
    });

    it('a first start: a fresh clone, no transcript looked for, everything else synced as is', async () => {
      const { paths } = mocks;
      mocks.store.getJson.mockResolvedValue(null);
      mocks.store.exists.mockResolvedValue(false);
      lists([], []);

      await expect(persistence.restore()).resolves.toEqual({ workspace: false });

      expect(mocks.store.list).toHaveBeenCalledTimes(1);
      expect(mocks.store.list).toHaveBeenCalledWith(WORKER_KEYS.MEMORY_PREFIX);
      expect(awsCalls(mocks, 's3', 'cp')).toEqual([]);
      expect(shellCalls(mocks, 'tar')).toEqual([]);
      expect(shellCalls(mocks, 'git')).toEqual([
        ['clone', `https://github.com/${EXAMPLE_REPO}.git`, paths.repoDir],
        ['-C', paths.repoDir, 'fetch', '--prune', 'origin'],
      ]);
      expect(awsCalls(mocks, 's3', 'sync')).toContainEqual([
        's3',
        'sync',
        `${S3}${WORKER_KEYS.PROJECTS_PREFIX}`,
        paths.projectsDir,
        '--quiet',
      ]);
    });

    it('a session whose transcript is not under transcripts/: its copy in the projects is kept', async () => {
      mocks.store.getJson.mockResolvedValue({ sessionId: SESSION });
      mocks.store.exists.mockResolvedValue(false);
      lists([`${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/other.jsonl`], []);

      await persistence.restore();

      expect(mocks.store.list).toHaveBeenCalledWith(WORKER_KEYS.TRANSCRIPTS_PREFIX);
      expect(awsCalls(mocks, 's3', 'cp')).toEqual([]);
      expect(awsCalls(mocks, 's3', 'sync')[0]).not.toContain('--exclude');
    });
  });

  describe('save', () => {
    const excludes = [
      ...WORKSPACE_EXCLUDES.flatMap((path) => ['--exclude', `./${path}`]),
      ...WORKSPACE_EXCLUDES_ANYWHERE.flatMap((name) => ['--exclude', name]),
    ];
    const tarCreate = () => [
      'czf',
      mocks.paths.workspaceArchive,
      ...excludes,
      '-C',
      mocks.paths.repoDir,
      '.',
    ];
    const workspaceUploads = () =>
      awsCalls(mocks, 's3', 'cp').filter((args) => args[3] === `${S3}${WORKER_KEYS.WORKSPACE}`);
    const savedMeta = () => JSON.parse(String(mocks.store.put.mock.calls.at(-1)?.[1]));
    /** tar fails as given (in order), then succeeds. */
    const tarFails = (...errors: Error[]) =>
      mocks.isolation.claudeSh.mockImplementation(async (cmd) => {
        if (cmd === 'tar' && errors.length) throw errors.shift();
        return '';
      });

    it('a restored session: everything uploaded, files removed locally removed in S3 too, meta saved', async () => {
      const { paths, state } = mocks;
      state.meta = { sessionId: SESSION, model: MODEL };
      state.memoryRestored = true;
      state.plansRestored = true;
      mkdirSync(join(paths.projectsDir, PROJECT, 'memory'), { recursive: true });
      mkdirSync(join(paths.projectsDir, OTHER_PROJECT), { recursive: true });
      mkdirSync(paths.plansDir, { recursive: true });

      await persistence.save();

      expect(shellCalls(mocks, 'mkdir')).toEqual([['-p', paths.claudeTmp]]);
      expect(shellCalls(mocks, 'tar')).toEqual([tarCreate()]);
      expect(mocks.isolation.awsClaude.mock.calls).toEqual([
        ['s3', 'cp', paths.workspaceArchive, `${S3}${WORKER_KEYS.WORKSPACE}`, '--quiet'],
        [
          's3',
          'sync',
          paths.projectsDir,
          `${S3}${WORKER_KEYS.PROJECTS_PREFIX}`,
          ...NO_FOLLOW,
          '--exclude',
          '*.jsonl',
          '--include',
          '*/*/*',
          '--exclude',
          '*/memory/*',
          '--quiet',
        ],
        [
          's3',
          'sync',
          paths.projectsDir,
          `${S3}${WORKER_KEYS.TRANSCRIPTS_PREFIX}`,
          ...NO_FOLLOW,
          '--exclude',
          '*',
          '--include',
          '*.jsonl',
          '--exclude',
          '*/*/*',
          '--quiet',
        ],
        [
          's3',
          'sync',
          join(paths.projectsDir, PROJECT, 'memory'),
          `${S3}${WORKER_KEYS.MEMORY_PREFIX}${PROJECT}/`,
          ...NO_FOLLOW,
          '--delete',
          '--quiet',
        ],
        [
          's3',
          'sync',
          paths.plansDir,
          `${S3}${WORKER_KEYS.PLANS_PREFIX}`,
          ...NO_FOLLOW,
          '--delete',
          '--quiet',
        ],
      ]);
      expect(mocks.store.put).toHaveBeenCalledWith(WORKER_KEYS.META, expect.any(String));
      expect(savedMeta()).toEqual({ sessionId: SESSION, model: MODEL, savedAt: NOW.toISOString() });
      expect(state.meta).toEqual(savedMeta());
      expect(mocks.pinned.scheduleUpdate).toHaveBeenCalled();
    });

    it('nothing restored yet: nothing deleted in S3; no projects or plans directory, nothing of theirs synced', async () => {
      const { paths } = mocks;
      mkdirSync(join(paths.projectsDir, PROJECT, 'memory'), { recursive: true });

      await persistence.save();

      const memorySync = awsCalls(mocks, 's3', 'sync').find((args) =>
        args[3]?.startsWith(`${S3}${WORKER_KEYS.MEMORY_PREFIX}`)
      );
      expect(memorySync).not.toContain('--delete');
      expect(awsCalls(mocks, 's3', 'sync').some((args) => args[2] === paths.plansDir)).toBe(false);
      expect(savedMeta()).toEqual({ sessionId: null, savedAt: NOW.toISOString() });
    });

    it('no projects directory: no memory synced; plans not restored: uploaded without deleting', async () => {
      const { paths } = mocks;
      mkdirSync(paths.plansDir, { recursive: true });

      await persistence.save();

      expect(
        awsCalls(mocks, 's3', 'sync').some((args) =>
          args[3]?.startsWith(`${S3}${WORKER_KEYS.MEMORY_PREFIX}`)
        )
      ).toBe(false);
      expect(awsCalls(mocks, 's3', 'sync')).toContainEqual([
        's3',
        'sync',
        paths.plansDir,
        `${S3}${WORKER_KEYS.PLANS_PREFIX}`,
        ...NO_FOLLOW,
        '--quiet',
      ]);
    });

    it('the working copy changed while archived: packed again after a pause, then uploaded', async () => {
      tarFails(shellError(TAR_CHANGED));

      const saving = persistence.save();
      await vi.advanceTimersByTimeAsync(WORKER.WORKSPACE_ARCHIVE_RETRY_MS - 1);
      expect(shellCalls(mocks, 'tar')).toHaveLength(1);
      await vi.runAllTimersAsync();
      await saving;

      expect(shellCalls(mocks, 'tar')).toHaveLength(2);
      expect(workspaceUploads()).toHaveLength(1);
    });

    it('the working copy kept changing: not uploaded (the previous copy stays), the rest of the save goes on', async () => {
      tarFails(
        ...Array.from({ length: WORKER.WORKSPACE_ARCHIVE_ATTEMPTS }, (_, attempt) =>
          shellError(attempt ? { code: TAR_CHANGED.code } : TAR_CHANGED)
        )
      );

      const saving = persistence.save();
      await vi.runAllTimersAsync();
      await saving;

      expect(shellCalls(mocks, 'tar')).toHaveLength(WORKER.WORKSPACE_ARCHIVE_ATTEMPTS);
      expect(workspaceUploads()).toEqual([]);
      expect(mocks.store.put).toHaveBeenCalledWith(WORKER_KEYS.META, expect.any(String));
    });

    it('tar failing otherwise fails the save; the next save still runs', async () => {
      const broken = shellError(TAR_BROKEN);
      tarFails(broken);

      await expect(persistence.save()).rejects.toBe(broken);
      expect(mocks.store.put).not.toHaveBeenCalled();

      await persistence.save();
      expect(mocks.store.put).toHaveBeenCalledTimes(1);
    });

    it('saves run one after another', async () => {
      let release: (value: string) => void = () => undefined;
      mocks.isolation.claudeSh.mockImplementationOnce(
        () => new Promise<string>((resolve) => (release = resolve))
      );

      const first = persistence.save();
      const second = persistence.save();
      await vi.runAllTimersAsync();
      expect(shellCalls(mocks, 'mkdir')).toHaveLength(1);

      release('');
      await Promise.all([first, second]);

      expect(shellCalls(mocks, 'mkdir')).toHaveLength(2);
      expect(mocks.store.put).toHaveBeenCalledTimes(2);
    });
  });
});
