import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECTS } from '../../../constants/projects';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { projectKey } from '../../../utils/projects/ProjectRecords';
import { projectRecord, projectsFixture, type ProjectsFixture } from './__mocks__/Projects.mock';

const NOW = Date.parse('2026-12-30T10:00:00Z');
const NAME = 'video';
const KEY = projectKey(NAME);
const iso = (ms: number): string => new Date(ms).toISOString();

describe('ProjectStore', () => {
  let fixture: ProjectsFixture;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    fixture = projectsFixture(createTestContainer());
  });

  afterEach(() => useRealTimers());

  /** The other lane changes the record just before this one writes it. */
  const meanwhile = (action: () => Promise<unknown>): void =>
    fixture.s3.before('PutObjectCommand', KEY, action);

  it('lists every readable record, the last changed first', async () => {
    const { store, s3 } = fixture;
    await store.create(projectRecord({ name: 'old', updatedAt: iso(NOW - 1) }));
    await store.create(projectRecord({ name: 'new', updatedAt: iso(NOW) }));
    await s3.send({
      constructor: { name: 'PutObjectCommand' },
      input: { Key: projectKey('broken'), Body: '{' },
    });
    expect((await store.list()).map(({ name }) => name)).toEqual(['new', 'old']);
  });

  it('a name is taken once, by a deleted project too', async () => {
    const { store } = fixture;
    expect(await store.create(projectRecord())).toBe(true);
    await store.remove(NAME);
    expect(await store.create(projectRecord({ title: 'Another' }))).toBe(false);
    expect(fixture.record(NAME)?.title).toBe(projectRecord().title);
  });

  it('keep, delete, restore: a kept project comes back kept, a draft with its full time', async () => {
    const { store } = fixture;
    await store.create(projectRecord());
    await store.remove(NAME);
    expect(fixture.record(NAME)).toMatchObject({ state: 'deleted', deletedAt: iso(NOW) });
    expect(await store.restore(NAME)).toMatchObject({
      state: 'draft',
      expiresAt: iso(NOW + PROJECTS.DRAFT_TTL_MS),
    });
    await store.keep(NAME);
    expect(fixture.record(NAME)?.expiresAt).toBeUndefined();
    await store.remove(NAME);
    const back = await store.restore(NAME);
    expect(back?.state).toBe('kept');
    expect(back).not.toHaveProperty('deletedAt');
    expect(back).not.toHaveProperty('restoreTo');
  });

  it('a deleted project is not kept, and not restored after its time', async () => {
    const { store } = fixture;
    await store.create(projectRecord());
    await store.remove(NAME);
    expect((await store.keep(NAME))?.state).toBe('deleted');
    expect((await store.touch(NAME))?.state).toBe('deleted');
    vi.setSystemTime(NOW + PROJECTS.RESTORE_MS);
    expect((await store.restore(NAME))?.state).toBe('deleted');
  });

  it('no project: every change answers null and writes nothing', async () => {
    const { store, s3 } = fixture;
    for (const change of [store.keep, store.remove, store.restore, store.liftLimit, store.touch])
      expect(await change.call(store, 'none')).toBeNull();
    expect(s3.objects.size).toBe(0);
  });

  it("the owner's button in the other lane at the moment of a save: both changes stay", async () => {
    const { store } = fixture;
    await store.create(projectRecord());
    meanwhile(() => store.keep(NAME));
    await store.change(NAME, (record) => ({ ...record, files: 9 }));
    expect(fixture.record(NAME)).toMatchObject({ state: 'kept', files: 9 });
  });

  describe('drafts whose time is over', () => {
    it('are deleted, restorable for the full 30 days from now; the others stay', async () => {
      const { store } = fixture;
      await store.create(projectRecord({ expiresAt: iso(NOW - 1) }));
      await store.create(projectRecord({ name: 'fresh', expiresAt: iso(NOW + 1) }));
      await store.create(projectRecord({ name: 'kept', state: 'kept', expiresAt: undefined }));
      const expired = await store.expireDrafts(await store.list());
      expect(expired.map(({ name }) => name)).toEqual([NAME]);
      expect(fixture.record(NAME)).toMatchObject({ state: 'deleted', deletedAt: iso(NOW) });
      expect(fixture.record('fresh')?.state).toBe('draft');
      expect(fixture.record('kept')?.state).toBe('kept');
    });

    it('one the owner keeps at that moment is not deleted', async () => {
      const { store } = fixture;
      await store.create(projectRecord({ expiresAt: iso(NOW - 1) }));
      const records = await store.list();
      meanwhile(() => store.keep(NAME));
      expect(await store.expireDrafts(records)).toEqual([]);
      expect(fixture.record(NAME)?.state).toBe('kept');
    });

    it('one that cannot be changed does not hide the others', async () => {
      const { store, s3 } = fixture;
      await store.create(projectRecord({ name: 'a', expiresAt: iso(NOW - 1) }));
      await store.create(projectRecord({ name: 'b', expiresAt: iso(NOW - 1) }));
      const records = await store.list();
      s3.before('GetObjectCommand', projectKey(records[0].name), async () => {
        throw new Error('S3 down');
      });
      expect((await store.expireDrafts(records)).map(({ name }) => name)).toEqual([
        records[1].name,
      ]);
    });
  });

  it('purge: files and record of a project past its 30 days, nothing of another', async () => {
    const { store, s3 } = fixture;
    const objects = (name: string) => [...s3.objects.keys()].filter((key) => key.includes(name));
    for (const [name, deletedAt] of [
      ['gone', iso(NOW - PROJECTS.RESTORE_MS)],
      ['gone-2', iso(NOW)],
    ]) {
      await store.create(projectRecord({ name, state: 'deleted', deletedAt }));
      s3.objects.set(`${PROJECTS.FILES_PREFIX}${name}/a.py`, { text: 'a', etag: '1' });
    }
    await store.purge(await store.list());
    expect(objects('gone/')).toEqual([]);
    expect(fixture.record('gone')).toBeNull();
    expect(objects('gone-2')).toHaveLength(2);
  });
});
