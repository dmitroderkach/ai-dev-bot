import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PROJECTS } from '../../../constants/projects';
import { createTestContainer } from '../../../test-utils';
import type { ProjectSyncResult } from '../../../types/projects';
import { projectFilesPrefix, projectKey } from '../../../utils/projects/ProjectRecords';
import {
  filesUnder,
  projectRecord,
  projectsFixture,
  type ProjectsFixture,
} from './__mocks__/Projects.mock';

const NAME = 'video';
const README = `${NAME}/${PROJECTS.README}`;
const MAIN = `${NAME}/src/main.py`;
const README_TEXT = '# Milky Way video\n\nA zoom from space to the street.\n';
const LIMIT = 100;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const OWNER_EXECUTE = 0o100;
const ALL_EXECUTE = 0o755;

describe('ProjectFolders', () => {
  let fixture: ProjectsFixture;

  /** Another worker run on the same bucket: an empty disk, no state. */
  const nextRun = (env: Record<string, string> = {}): void => {
    fixture = projectsFixture(createTestContainer(), { s3: fixture.s3, cli: fixture.cli, env });
  };
  const path = (name: string): string => join(fixture.root, name);
  const statusOf = async (folder = NAME): Promise<string | undefined> =>
    (await fixture.folders.sync()).find((item) => item.folder === folder)?.status;
  /** A project of an earlier run, in the bucket only. */
  const savedProject = async (): Promise<void> => {
    fixture.write(README, README_TEXT);
    fixture.write(MAIN, 'print(1)');
    await fixture.folders.sync();
    fixture.folders.takeNotices();
    nextRun();
  };
  const inBucket = (file: string): string | null =>
    fixture.s3.read(`${projectFilesPrefix(NAME)}${file}`);

  beforeEach(() => {
    fixture = projectsFixture(createTestContainer());
  });

  describe('a new folder', () => {
    it('becomes a draft by itself, described by its PROJECT.md, told once', async () => {
      fixture.write(README, README_TEXT);
      fixture.write(MAIN, 'print(1)');
      expect(await fixture.folders.sync()).toEqual([
        { folder: NAME, name: NAME, status: 'created' },
      ]);
      expect(fixture.saved(NAME)).toEqual([PROJECTS.README, 'src/main.py']);
      const record = fixture.record(NAME);
      expect(record).toMatchObject({
        title: 'Milky Way video',
        description: 'A zoom from space to the street.',
        documented: true,
        state: 'draft',
        files: 2,
      });
      expect(fixture.folders.takeNotices()).toEqual([
        { folder: NAME, name: NAME, title: 'Milky Way video', createdUntil: record?.expiresAt },
      ]);
      expect(fixture.folders.takeNotices()).toEqual([]);
      expect(await statusOf()).toBe('unchanged');
    });

    it('without a PROJECT.md: under its own name', async () => {
      fixture.write('My Video/a.py', 'a');
      await fixture.folders.sync();
      expect(fixture.record('my-video')).toMatchObject({ title: 'My Video', documented: false });
    });

    it('named like a saved project that is not open: a project of its own, the saved one untouched', async () => {
      await savedProject();
      fixture.write(`${NAME}/other.txt`, 'another project');
      expect(await fixture.folders.sync()).toEqual([
        { folder: NAME, name: 'video-2', status: 'created' },
      ]);
      expect(fixture.saved(NAME)).toEqual([PROJECTS.README, 'src/main.py']);
      expect(fixture.saved('video-2')).toEqual(['other.txt']);
      expect(fixture.record('video-2')?.title).toBe('video-2');
    });

    it('an empty one is no project yet', async () => {
      mkdirSync(path(NAME), { recursive: true });
      expect(await statusOf()).toBe('empty');
      expect(fixture.record(NAME)).toBeNull();
    });

    it('its first save fails: tried again as the same project, still told as new', async () => {
      fixture.write(MAIN, 'print(1)');
      fixture.cli.failures = 1;
      expect(await fixture.folders.sync()).toEqual([
        expect.objectContaining({ name: NAME, status: 'failed', error: expect.any(String) }),
      ]);
      expect(fixture.folders.takeNotices()).toEqual([]);
      expect(await statusOf()).toBe('created');
      expect(fixture.record('video-2')).toBeNull();
      expect(fixture.folders.takeNotices()).toHaveLength(1);
    });
  });

  describe('open', () => {
    beforeEach(savedProject);

    it('nothing is on the disk before it; then the whole project, its programs runnable', async () => {
      await fixture.store.change(NAME, (record) => ({ ...record, executable: ['src/main.py'] }));
      expect(filesUnder(fixture.root)).toEqual([]);
      expect(await fixture.folders.download(NAME)).toBe(path(NAME));
      expect(filesUnder(path(NAME))).toEqual([PROJECTS.README, 'src/main.py']);
      expect(statSync(path(MAIN)).mode & OWNER_EXECUTE).toBeTruthy();
      expect(await statusOf()).toBe('unchanged');
      expect(await fixture.folders.download(NAME)).toBe(path(NAME));
    });

    it('a draft opened gets its full time again', async () => {
      await fixture.store.change(NAME, (record) => ({
        ...record,
        expiresAt: LONG_AGO.toISOString(),
      }));
      await fixture.folders.download(NAME);
      expect(Date.parse(fixture.record(NAME)?.expiresAt ?? '')).toBeGreaterThan(Date.now());
    });

    it('a file missing after the download: not opened, and nothing deleted in the bucket', async () => {
      fixture.cli.skipped = ['src/main.py'];
      await expect(fixture.folders.download(NAME)).rejects.toThrow(/1 of 2 files downloaded/);
      expect(existsSync(path(NAME))).toBe(false);
      expect(await fixture.folders.sync()).toEqual([]);
      expect(fixture.saved(NAME)).toHaveLength(2);
      await fixture.folders.download(NAME);
      expect(await statusOf()).toBe('unchanged');
    });

    it('a folder of that name made here is never taken for the project, even while it is downloaded', async () => {
      fixture.write(`${NAME}/mine.txt`, 'mine');
      await expect(fixture.folders.download(NAME)).rejects.toThrow(/is another project/);
      rmSync(path(NAME), { recursive: true });
      // Claude makes it between the check and the end of the download
      fixture.s3.before('ListObjectsV2Command', '', async () =>
        fixture.write(`${NAME}/mine.txt`, 'mine')
      );
      await expect(fixture.folders.download(NAME)).rejects.toThrow();
      await fixture.folders.sync();
      expect(fixture.saved(NAME)).toEqual([PROJECTS.README, 'src/main.py']);
      expect(fixture.saved('video-2')).toEqual(['mine.txt']);
    });

    it('a deleted or an unknown one is refused', async () => {
      await fixture.store.remove(NAME);
      await expect(fixture.folders.download(NAME)).rejects.toThrow(/project restore video/);
      await expect(fixture.folders.download('none')).rejects.toThrow(/no project none/);
    });

    it('a file saved before a rule called it a secret does not block the project', async () => {
      const key = `${projectFilesPrefix(NAME)}.aws/config`;
      fixture.s3.objects.set(key, { text: 'x', etag: '1' });
      fixture.s3.objects.set(`${projectFilesPrefix(NAME)}.aws/cli/x`, { text: 'x', etag: '1' });
      await expect(fixture.folders.download(NAME)).resolves.toBe(path(NAME));
    });
  });

  describe('changes of an open project', () => {
    beforeEach(async () => {
      await savedProject();
      await fixture.folders.download(NAME);
    });

    it('are saved with their deletions, and the draft gets its time again', async () => {
      const before = Date.parse(fixture.record(NAME)?.updatedAt ?? '');
      fixture.write(MAIN, 'print(22)');
      fixture.write(`${NAME}/new.txt`, 'new');
      rmSync(path(README));
      expect(await statusOf()).toBe('saved');
      expect(fixture.saved(NAME)).toEqual(['new.txt', 'src/main.py']);
      expect(inBucket('src/main.py')).toBe('print(22)');
      expect(Date.parse(fixture.record(NAME)?.updatedAt ?? '')).toBeGreaterThanOrEqual(before);
      expect(fixture.folders.takeNotices()).toEqual([]);
    });

    it('an emptied or a removed folder deletes nothing', async () => {
      rmSync(path(NAME), { recursive: true });
      mkdirSync(path(NAME));
      expect(await statusOf()).toBe('empty');
      rmSync(path(NAME), { recursive: true });
      expect(await fixture.folders.sync()).toEqual([]);
      expect(fixture.saved(NAME)).toHaveLength(2);
      await fixture.folders.download(NAME);
      expect(filesUnder(path(NAME))).toHaveLength(2);
    });

    it('a folder being removed while it is read: no deletion, the next save looks again', async () => {
      fixture.write(MAIN, 'print(22)');
      fixture.write(`${NAME}/a.txt`, 'a');
      rmSync(path(README));
      const folders = fixture.folders as unknown as { stageFile: (...args: unknown[]) => void };
      const stageFile = folders.stageFile.bind(folders);
      folders.stageFile = (...args) => {
        stageFile(...args);
        rmSync(path(MAIN), { force: true });
      };
      expect(await statusOf()).toBe('saved');
      expect(fixture.saved(NAME)).toEqual([PROJECTS.README, 'a.txt', 'src/main.py']);
      folders.stageFile = stageFile;
      expect(await statusOf()).toBe('saved');
      expect(fixture.saved(NAME)).toEqual(['a.txt']);
    });

    it('a save that failed is made again even when the folder is changed back', async () => {
      const original = path('original');
      renameSync(path(MAIN), original);
      fixture.write(MAIN, 'broken()');
      fixture.cli.failures = 1;
      expect(await statusOf()).toBe('failed');
      renameSync(original, path(MAIN));
      expect(await statusOf()).toBe('saved');
      expect(inBucket('src/main.py')).toBe('print(1)');
    });

    it('a file of the same size and an older time moved over a saved one is saved too', async () => {
      const other = path('.other');
      writeFileSync(other, 'print(9)');
      utimesSync(other, LONG_AGO, LONG_AGO);
      renameSync(other, path(MAIN));
      expect(await statusOf()).toBe('saved');
      expect(inBucket('src/main.py')).toBe('print(9)');
      // The project's own file keeps its time
      expect(statSync(path(MAIN)).mtimeMs).toBe(LONG_AGO.getTime());
      expect(await statusOf()).toBe('unchanged');
    });

    it('a file written again with the same size while the save runs is saved by the next one', async () => {
      fixture.write(MAIN, 'print(2)');
      const written = Date.now();
      await fixture.folders.sync();
      fixture.write(MAIN, 'print(3)');
      utimesSync(path(MAIN), new Date(written), new Date(written));
      expect(await statusOf()).toBe('saved');
      expect(inBucket('src/main.py')).toBe('print(3)');
    });

    it('a mode alone is saved in the record', async () => {
      chmodSync(path(MAIN), ALL_EXECUTE);
      expect(await statusOf()).toBe('saved');
      expect(fixture.record(NAME)?.executable).toEqual(['src/main.py']);
    });

    it('deleted by the owner, before or during a save: it stays deleted; restored, it is saved again', async () => {
      fixture.write(MAIN, 'print(22)');
      fixture.cli.beforeUpload = () => void fixture.store.remove(NAME);
      expect(await statusOf()).toBe('deleted');
      fixture.write(MAIN, 'print(333)');
      expect(await statusOf()).toBe('deleted');
      expect(fixture.record(NAME)?.state).toBe('deleted');
      expect(fixture.record('video-2')).toBeNull();
      expect(inBucket('src/main.py')).toBe('print(22)');
      await fixture.store.restore(NAME);
      expect(await statusOf()).toBe('saved');
      expect(inBucket('src/main.py')).toBe('print(333)');
    });

    it('one failing project does not stop the others', async () => {
      fixture.write(MAIN, 'print(22)');
      fixture.write('website/index.html', '<p>');
      fixture.cli.failures = 1;
      const statuses = (await fixture.folders.sync()).map(
        ({ folder, status }: ProjectSyncResult) => [folder, status]
      );
      expect(statuses).toEqual([
        [NAME, 'failed'],
        ['website', 'created'],
      ]);
    });
  });

  describe('what is left out', () => {
    it('ignored files, secrets and symlinks never reach the CLI; new secrets are told once', async () => {
      const outside = join(mkdtempSync(join(tmpdir(), 'outside-')), 'passwd');
      writeFileSync(outside, 'root');
      fixture.write(MAIN, 'print(1)');
      fixture.write(`${NAME}/${PROJECTS.IGNORE_FILE}`, 'segments\n');
      fixture.write(`${NAME}/segments/1.mp4`, 'large');
      fixture.write(`${NAME}/node_modules/x/index.js`, 'x');
      fixture.write(`${NAME}/.env`, 'KEY=1');
      symlinkSync(outside, path(`${NAME}/link`));
      await fixture.folders.sync();
      expect(fixture.saved(NAME)).toEqual([PROJECTS.IGNORE_FILE, 'src/main.py']);
      expect(fixture.record(NAME)?.secrets).toEqual(['.env']);
      expect(fixture.folders.takeNotices()).toEqual([
        expect.objectContaining({ secrets: ['.env'] }),
      ]);
      expect(await statusOf()).toBe('unchanged');

      // A second one comes: only that one is told, though no other file changed
      fixture.write(`${NAME}/server.pem`, 'key');
      expect(await statusOf()).toBe('saved');
      expect(fixture.folders.takeNotices()).toEqual([
        { folder: NAME, name: NAME, title: NAME, secrets: ['server.pem'] },
      ]);
      expect(await statusOf()).toBe('unchanged');
      expect(fixture.folders.takeNotices()).toEqual([]);
    });
  });

  describe('over the size limit', () => {
    const large = 'x'.repeat(LIMIT);

    beforeEach(() => {
      fixture = projectsFixture(createTestContainer(), {
        env: { PROJECT_SIZE_LIMIT_BYTES: String(LIMIT) },
      });
    });

    it('the small files are saved, the owner is asked once, and the press saves the large ones', async () => {
      fixture.write(MAIN, 'print(1)');
      fixture.write(`${NAME}/out/film.mp4`, large);
      await fixture.folders.sync();
      expect(fixture.saved(NAME)).toEqual(['src/main.py']);
      const heldBack = {
        limit: LIMIT,
        files: 1,
        bytes: LIMIT,
        largest: [{ name: 'out', bytes: LIMIT }],
      };
      expect(fixture.record(NAME)?.heldBack).toEqual(heldBack);
      expect(fixture.folders.takeNotices()).toEqual([
        expect.objectContaining({ askLimit: heldBack }),
      ]);
      fixture.write(MAIN, 'print(22)');
      expect(await statusOf()).toBe('saved');
      expect(fixture.folders.takeNotices()).toEqual([]);

      await fixture.store.liftLimit(NAME);
      expect(await statusOf()).toBe('saved');
      expect(fixture.saved(NAME)).toEqual(['out/film.mp4', 'src/main.py']);
      expect(fixture.record(NAME)?.heldBack).toBeUndefined();
    });

    it('a large file saved before the project grew over the limit stays in the bucket', async () => {
      fixture.write(MAIN, 'print(1)');
      fixture.write(`${NAME}/a.wav`, 'x'.repeat(LIMIT / 2));
      await fixture.folders.sync();
      fixture.write(`${NAME}/b.wav`, 'x'.repeat(LIMIT / 2));
      await fixture.folders.sync();
      expect(fixture.saved(NAME)).toContain('a.wav');
    });
  });

  describe('close', () => {
    beforeEach(async () => {
      await savedProject();
      await fixture.folders.download(NAME);
    });

    it('saves the last changes and removes the folder; opened again it is the same project', async () => {
      fixture.write(MAIN, 'print(22)');
      fixture.write(`${NAME}/node_modules/x.js`, 'installed again');
      await fixture.folders.close(NAME);
      expect(existsSync(path(NAME))).toBe(false);
      expect(await fixture.folders.sync()).toEqual([]);
      await fixture.folders.download(NAME);
      expect(readFileSync(path(MAIN), 'utf8')).toBe('print(22)');
      expect(await statusOf()).toBe('unchanged');
    });

    it.each([
      ['a file .projectignore leaves out', 'film.mp4', /film\.mp4/],
      ['a secret', '.env', /\.env/],
    ])('refused while %s would be lost, done with --discard', async (_what, file, message) => {
      fixture.write(`${NAME}/${PROJECTS.IGNORE_FILE}`, 'film.mp4\n');
      fixture.write(`${NAME}/${file}`, 'x');
      await expect(fixture.folders.close(NAME)).rejects.toThrow(message);
      expect(existsSync(path(NAME))).toBe(true);
      await fixture.folders.close(NAME, { discard: true });
      expect(existsSync(path(NAME))).toBe(false);
      expect(fixture.saved(NAME)).toHaveLength(3);
    });

    it('refused when the save failed, when the folder changed meanwhile, or when the project is deleted', async () => {
      fixture.write(MAIN, 'print(22)');
      fixture.cli.failures = 1;
      await expect(fixture.folders.close(NAME)).rejects.toThrow(/not saved .*not closed/);
      fixture.cli.beforeUpload = () => fixture.write(MAIN, 'print(4444)');
      await expect(fixture.folders.close(NAME)).rejects.toThrow(/changed during this save/);
      await fixture.store.remove(NAME);
      await expect(fixture.folders.close(NAME)).rejects.toThrow(/--discard/);
      expect(readFileSync(path(MAIN), 'utf8')).toBe('print(4444)');
      await expect(fixture.folders.close('none')).rejects.toThrow(/not open here/);
    });
  });

  it('a record purged or unreadable while its folder is open: the folder becomes a new draft', async () => {
    fixture.write(MAIN, 'print(1)');
    await fixture.folders.sync();
    fixture.s3.objects.delete(projectKey(NAME));
    expect(await statusOf()).toBe('created');
    expect(fixture.record(NAME)).toMatchObject({ state: 'draft', files: 1 });
  });

  it('a record without files (its first save never ended) opens as an empty folder', async () => {
    await fixture.store.create(projectRecord({ files: 0 }));
    copyFileSync(__filename, join(fixture.root, '..', 'unrelated'));
    await fixture.folders.download(NAME);
    expect(filesUnder(path(NAME))).toEqual([]);
  });
});
