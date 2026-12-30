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
import { ShellCommandError } from '../../../../errors/ShellCommandError';
import { NO_FOLLOW } from '../../../../clients/aws/S3TreeSync';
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
const TAR_CHANGED = { exitCode: 1, stderr: 'tar: ./src: file changed as we read it' } as const;
const TAR_BROKEN = { exitCode: 2, stderr: 'tar: cannot open' } as const;
/** Restore downloads show errors and warnings (`--quiet` hid both). */
const RESTORE_OUTPUT = '--only-show-errors';
const SYNC_FAILED = {
  exitCode: 1,
  stderr: 'download failed: s3://bucket/claude/projects/a.json Connection was closed',
} as const;
const SYNC_SKIPPED = {
  exitCode: 2,
  stderr:
    'warning: Skipping file /home/worker/.claude/projects/-x/a.jsonl. File does not exist.\n' +
    'warning: Skipping file /home/worker/.claude/projects/-x/b.json. File/Directory is not readable.',
} as const;

/** IsolationRunner's error of a failed command. */
const shellError = (fields: { exitCode: number; stderr?: string }): Error =>
  new ShellCommandError(
    `cmd: failed (exit ${fields.exitCode})`,
    'cmd',
    fields.exitCode,
    fields.stderr ?? ''
  );
const syncError = (fields: { exitCode: number; stderr: string }): Error =>
  new ShellCommandError(
    `aws s3 sync: failed (exit ${fields.exitCode})`,
    'aws s3 sync',
    fields.exitCode,
    fields.stderr
  );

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

      expect(mocks.projects.load).toHaveBeenCalledTimes(1);
      expect(mocks.state.meta).toEqual(meta);
      expect(mocks.store.getJson).toHaveBeenCalledWith(WORKER_KEYS.META);
      expect(mocks.store.exists).toHaveBeenCalledWith(WORKER_KEYS.WORKSPACE);
      expect(awsCalls(mocks, 's3', 'cp')).toEqual([
        ['s3', 'cp', `${S3}${WORKER_KEYS.WORKSPACE}`, paths.workspaceArchive, RESTORE_OUTPUT],
        [
          's3',
          'cp',
          `${S3}${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/${SESSION}.jsonl`,
          join(paths.projectsDir, PROJECT, `${SESSION}.jsonl`),
          RESTORE_OUTPUT,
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
            RESTORE_OUTPUT,
          ],
          [
            's3',
            'sync',
            `${S3}${WORKER_KEYS.MEMORY_PREFIX}${PROJECT}/`,
            join(paths.projectsDir, PROJECT, 'memory'),
            RESTORE_OUTPUT,
          ],
          ['s3', 'sync', `${S3}${WORKER_KEYS.PLANS_PREFIX}`, paths.plansDir, RESTORE_OUTPUT],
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
        RESTORE_OUTPUT,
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

    describe('a failed download', () => {
      const first = () => {
        mocks.store.getJson.mockResolvedValue(null);
        mocks.store.exists.mockResolvedValue(false);
        lists([], []);
      };
      const projectsSync = (args: string[]) =>
        args[1] === 'sync' && args[2] === `${S3}${WORKER_KEYS.PROJECTS_PREFIX}`;
      /** The projects sync fails as given (in order), then succeeds; the other calls succeed. */
      const projectsSyncFails = (...errors: Error[]) =>
        mocks.isolation.awsClaude.mockImplementation(async (...args) => {
          if (projectsSync(args) && errors.length) throw errors.shift();
          return '';
        });
      const projectsSyncs = () => mocks.isolation.awsClaude.mock.calls.filter(projectsSync);

      it('a transient failure is tried once more after a pause, then the start goes on', async () => {
        first();
        projectsSyncFails(syncError(SYNC_FAILED));

        const restore = persistence.restore();
        await vi.advanceTimersByTimeAsync(WORKER.RESTORE_RETRY_MS);
        await expect(restore).resolves.toEqual({ workspace: false });

        expect(projectsSyncs()).toHaveLength(WORKER.RESTORE_ATTEMPTS);
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`failed (attempt 1/${WORKER.RESTORE_ATTEMPTS}), trying again`),
          { error: expect.objectContaining({ exitCode: SYNC_FAILED.exitCode }) }
        );
      });

      it('failing again: the error with its exit code and stderr reaches the start', async () => {
        first();
        const last = syncError(SYNC_FAILED);
        projectsSyncFails(syncError(SYNC_FAILED), last);

        const restore = persistence.restore().catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(WORKER.RESTORE_RETRY_MS);

        await expect(restore).resolves.toBe(last);
        expect(projectsSyncs()).toHaveLength(WORKER.RESTORE_ATTEMPTS);
      });

      it('exit code 2 (files skipped, the rest downloaded): a warning with the skipped paths, no retry', async () => {
        first();
        projectsSyncFails(syncError(SYNC_SKIPPED));

        await expect(persistence.restore()).resolves.toEqual({ workspace: false });

        expect(projectsSyncs()).toHaveLength(1);
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('skipped files, the rest restored'),
          { skipped: SYNC_SKIPPED.stderr.split('\n') }
        );
        expect(mocks.state.memoryRestored).toBe(true);
      });

      it('exit code 2 of a single-file download is a failure: tried again', async () => {
        mocks.store.getJson.mockResolvedValue({ sessionId: SESSION });
        mocks.store.exists.mockResolvedValue(false);
        lists([`${WORKER_KEYS.TRANSCRIPTS_PREFIX}${PROJECT}/${SESSION}.jsonl`], []);
        const failures = [syncError(SYNC_SKIPPED)];
        mocks.isolation.awsClaude.mockImplementation(async (...args) => {
          if (args[1] === 'cp' && failures.length) throw failures.shift();
          return '';
        });

        const restore = persistence.restore();
        await vi.advanceTimersByTimeAsync(WORKER.RESTORE_RETRY_MS);
        await expect(restore).resolves.toEqual({ workspace: false });

        expect(awsCalls(mocks, 's3', 'cp')).toHaveLength(WORKER.RESTORE_ATTEMPTS);
      });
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
          shellError(attempt ? { exitCode: TAR_CHANGED.exitCode } : TAR_CHANGED)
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
      // The side projects are saved on their own, whatever became of the session's save
      expect(mocks.projects.schedule).toHaveBeenCalledTimes(1);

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
