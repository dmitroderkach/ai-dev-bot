import { beforeEach, describe, expect, it } from 'vitest';
import { PROJECTS } from '../../../constants/projects';
import { createTestContainer } from '../../../test-utils';
import type { ProjectSyncReport } from '../../../types/projects';
import { projectRecord, projectsFixture, type ProjectsFixture } from './__mocks__/Projects.mock';

const NAME = 'video';
const README = `${NAME}/${PROJECTS.README}`;
const LONG_AGO = '2020-01-01T00:00:00.000Z';

describe('ProjectCommand', () => {
  let fixture: ProjectsFixture;
  const run = (...args: string[]): Promise<string> => fixture.command.run(args);

  beforeEach(() => {
    fixture = projectsFixture(createTestContainer());
  });

  it('list: every project with its state, what is open or not saved yet; none', async () => {
    expect(await run('list')).toBe('no projects');
    await fixture.store.create(projectRecord({ name: 'website', state: 'kept' }));
    await fixture.store.create(
      projectRecord({ name: 'gone', state: 'deleted', deletedAt: LONG_AGO })
    );
    await fixture.store.create(
      projectRecord({ name: 'old', state: 'deleted', deletedAt: new Date().toISOString() })
    );
    fixture.write(`${NAME}/a.py`, 'a');
    await run('sync');
    fixture.write('new/a.py', 'a');
    const list = await run('list');
    expect(list).toMatch(/^website: Milky Way video · kept · 2 KB · changed /m);
    expect(list).toMatch(/^video: video · draft until .* · open in ~\/projects\/video$/m);
    expect(list).toMatch(/^old: .*deleted, restorable until/m);
    expect(list).toMatch(/^~\/projects\/new: not saved yet/m);
    expect(list).not.toMatch(/^gone/m);
  });

  it("sync --json: the worker gets the results and what the chat is told, Claude's own sync before it too", async () => {
    fixture.write(`${NAME}/a.py`, 'a');
    expect(await run('sync')).toBe(`${NAME}: created`);
    const report = JSON.parse(await run('sync', '--json')) as ProjectSyncReport;
    expect(report.results).toEqual([{ folder: NAME, name: NAME, status: 'unchanged' }]);
    expect(report.notices).toEqual([
      expect.objectContaining({ name: NAME, createdUntil: expect.any(String) }),
    ]);
    expect((JSON.parse(await run('sync', '--json')) as ProjectSyncReport).notices).toEqual([]);
  });

  it('sync: another name, a failure and a deleted project are said', async () => {
    expect(await run('sync')).toBe('no folders in ~/projects');
    await fixture.store.create(projectRecord());
    fixture.write(`${NAME}/a.py`, 'a');
    expect(await run('sync')).toBe(`${NAME}: created · as video-2`);
    fixture.write(`${NAME}/a.py`, 'ab');
    fixture.cli.failures = 1;
    expect(await run('sync')).toMatch(/video: failed · as video-2 · .*exit 1/);
    await run('delete', 'video-2');
    expect(await run('sync')).toMatch(/not saved any more \(project restore video-2\)/);
  });

  it('keep: only with a PROJECT.md', async () => {
    fixture.write(`${NAME}/a.py`, 'a');
    await run('sync');
    await expect(run('keep', NAME)).rejects.toThrow(/has no PROJECT\.md/);
    fixture.write(README, '# Video');
    await run('sync');
    expect(await run('keep', NAME)).toBe('kept for good: video');
    expect(fixture.record(NAME)?.state).toBe('kept');
  });

  it('delete, restore, open, close', async () => {
    fixture.write(README, '# Video');
    await run('sync');
    expect(await run('close', NAME)).toMatch(/^closed: video/);
    expect(await run('delete', NAME)).toMatch(/^deleted: video, restorable until 2/);
    await expect(run('keep', NAME)).rejects.toThrow(/project restore video first/);
    await expect(run('open', NAME)).rejects.toThrow(/is deleted/);
    expect(await run('restore', NAME)).toMatch(/^restored: video \(draft until/);
    expect(await run('restore', NAME)).toBe('not deleted: video');
    expect(await run('open', NAME)).toMatch(/^open: .*\/video \(read PROJECT\.md first\)$/);
  });

  it('a project past its 30 days cannot be restored', async () => {
    await fixture.store.create(projectRecord({ state: 'deleted', deletedAt: LONG_AGO }));
    await expect(run('restore', NAME)).rejects.toThrow(/can no longer be restored/);
  });

  it.each([[[]], [['nonsense']], [['open']], [['open', '../x']], [['delete', 'none']]])(
    '%j is refused',
    async (args) => {
      await expect(run(...args)).rejects.toThrow(/usage|a project name is needed|no project none/);
    }
  );
});
