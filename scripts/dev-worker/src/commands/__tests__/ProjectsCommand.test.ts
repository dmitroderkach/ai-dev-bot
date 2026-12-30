import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { PROJECTS } from '../../constants/projects';
import { TELEGRAM } from '../../constants/telegram';
import { BestEffort } from '../../core/BestEffort';
import { Chat } from '../../services/chat/Chat';
import { OwnerTimeZone } from '../../services/chat/OwnerTimeZone';
import { ProjectArchive } from '../../services/projects/ProjectArchive';
import { PROJECT_ACTIONS, ProjectMessages } from '../../services/projects/ProjectMessages';
import {
  projectRecord,
  projectsFixture,
  type ProjectsFixture,
} from '../../services/projects/__tests__/__mocks__/Projects.mock';
import { createTestContainer } from '../../test-utils';
import type { ProjectRecord } from '../../types/projects';
import type { InlineKeyboard } from '../../types/telegram';
import { stripCallbackPrefix } from '../../utils/fast-lane/FastLaneCallbacks';
import { parseCallback } from '../../utils/telegram/TelegramFormat';
import { ProjectsCommand } from '../ProjectsCommand';

const MESSAGE = 7;
const NAME = 'video';
const LONG_AGO = '2020-01-01T00:00:00.000Z';
const ZIP_START = 'PK';

/** `/projects` in either lane: what the owner sees and presses, over a real store. */
describe('ProjectsCommand', () => {
  let fixture: ProjectsFixture;
  let chat: MockProxy<Chat>;
  let command: ProjectsCommand;
  let html: string;
  let keyboard: InlineKeyboard | undefined;

  const seed = (patch: Partial<ProjectRecord> = {}): Promise<boolean> =>
    fixture.store.create(projectRecord(patch));
  const labels = (): string[] =>
    (keyboard?.inline_keyboard ?? []).flat().map((button) => button.text);
  /** Press the button of the message shown last, as dev-bot and the lane hand it over. */
  const press = async (label: RegExp): Promise<void> => {
    const button = (keyboard?.inline_keyboard ?? []).flat().find(({ text }) => label.test(text));
    expect(button, String(label)).toBeTruthy();
    const { kind, id, value } = parseCallback(stripCallbackPrefix(button?.callback_data));
    expect(kind).toBe(PROJECTS.CALLBACK);
    await command.onButton(MESSAGE, id, value);
  };
  const said = (): string => String(chat.say.mock.calls.at(-1)?.[0]);

  beforeEach(() => {
    const container = createTestContainer();
    fixture = projectsFixture(container);
    chat = mock<Chat>();
    chat.sayHtml.mockImplementation(async (text, markup) => {
      [html, keyboard] = [text, markup];
      return { message_id: MESSAGE } as never;
    });
    chat.editHtml.mockImplementation(async (_id, text, markup) => {
      [html, keyboard] = [text, markup];
      return true;
    });
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation(async (_call, action) => {
      try {
        return await action();
      } catch {
        return undefined;
      }
    });
    container.bind(Chat).toInstance(chat);
    container.bind(BestEffort).toInstance(bestEffort);
    for (const service of [OwnerTimeZone, ProjectMessages, ProjectArchive, ProjectsCommand])
      container.bind(service).toSelf();
    command = container.get(ProjectsCommand);
  });

  it('the list: a numbered button each, the deleted ones apart, a gone one left out', async () => {
    await command.report();
    expect(html).toContain('No side projects yet');
    await seed({ title: '<b>Bold</b>' });
    await seed({ name: 'site', title: 'Site', state: 'kept' });
    await seed({
      name: 'old',
      title: 'Old',
      state: 'deleted',
      deletedAt: new Date().toISOString(),
    });
    await seed({ name: 'gone', title: 'Gone', state: 'deleted', deletedAt: LONG_AGO });
    await command.report();
    expect(html).toContain('&lt;b&gt;Bold&lt;/b&gt;');
    expect(html).toContain('📌 kept for good · 2 KB');
    expect(html.indexOf('Deleted, can still be restored')).toBeGreaterThan(html.indexOf('Site'));
    expect(html).not.toContain('Gone');
    expect(labels()).toEqual(['1', '2', '3']);
  });

  it('more projects than fit: how many are not shown', async () => {
    for (let i = 0; i < PROJECTS.LIST_MAX + 2; i++) await seed({ name: `p${i}` });
    await command.report();
    expect(labels()).toHaveLength(PROJECTS.LIST_MAX);
    expect(html).toContain('Not shown: 2 more');
  });

  it('every button fits a callback, with the longest name', async () => {
    await seed({ name: 'a'.repeat(PROJECTS.NAME_MAX) });
    await command.report();
    await press(/^1$/);
    await press(/Delete/);
    expect(labels()).toEqual(['🗑 Yes, delete', '✖️ Cancel']);
  });

  it('a card: kept for good by one press; then no such button', async () => {
    await seed();
    await command.report();
    await press(/^1$/);
    expect(html).toContain('A zoom from space to the street.');
    await press(/Keep for good/);
    expect(fixture.record(NAME)?.state).toBe('kept');
    expect(labels()).not.toContain('📌 Keep for good');
    await press(/All projects/);
    expect(labels()).toEqual(['1']);
  });

  it('delete asks first; restore brings it back; an old button of a deleted project changes nothing', async () => {
    await seed();
    await command.report();
    await press(/^1$/);
    const card = keyboard;
    await press(/Delete/);
    expect(html).toContain('It can be restored for 30 days');
    expect(fixture.record(NAME)?.state).toBe('draft');
    await press(/Yes, delete/);
    expect(fixture.record(NAME)?.state).toBe('deleted');
    expect(labels()).toEqual(['↩️ Restore', '◀️ All projects']);
    const deletedCard = keyboard;
    command.continueWork = vi.fn();
    keyboard = card;
    await press(/Continue work/);
    expect(command.continueWork).not.toHaveBeenCalled();
    expect(labels()).toEqual(['↩️ Restore', '◀️ All projects']);
    keyboard = deletedCard;
    await press(/Restore/);
    expect(fixture.record(NAME)?.state).toBe('draft');
  });

  it("continue: a task for the worker; a draft past its date is not deleted at the worker's start", async () => {
    await seed({ expiresAt: LONG_AGO });
    command.continueWork = vi.fn();
    await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.CONTINUE);
    expect(command.continueWork).toHaveBeenCalledWith(
      expect.stringContaining(`project open ${NAME}`),
      `Continue the side project ${NAME}`
    );
    expect(await fixture.store.expireDrafts(await fixture.store.list())).toEqual([]);
  });

  it('files over the limit: named in the card, saved after the press, or left out', async () => {
    const limit = 500 * 1024 * 1024;
    await seed({
      heldBack: { limit, files: 1, bytes: limit, largest: [{ name: 'out', bytes: limit }] },
      secrets: ['.env'],
    });
    await command.report();
    await press(/^1$/);
    expect(html).toContain('Not saved, over 500 MB: out (500 MB)');
    expect(html).toContain('look like secrets: .env');
    await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.LEAVE_LIMIT);
    expect(fixture.record(NAME)?.limitLifted).toBeUndefined();
    await press(/Save the large files too/);
    expect(fixture.record(NAME)?.limitLifted).toBe(true);
    expect(chat.edit).toHaveBeenCalledTimes(2);
  });

  describe('the archive', () => {
    it('of the saved files, in a folder of its name', async () => {
      fixture.write(`${NAME}/a.py`, 'print(1)');
      await fixture.folders.sync();
      await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.ARCHIVE);
      const [name, content] = chat.sendDocument.mock.calls[0];
      expect(name).toBe('video.zip');
      const text = Buffer.from(content).toString('latin1');
      expect(text.startsWith(ZIP_START)).toBe(true);
      expect(text).toContain('video/a.py');
    });

    it('no files, too large by the record, by the files or by the archive, a failure: said, nothing sent', async () => {
      await seed();
      await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.ARCHIVE);
      expect(said()).toContain('no saved files yet');
      await seed({ name: 'large', bytes: PROJECTS.ARCHIVE_MAX_BYTES + 1 });
      await command.onButton(MESSAGE, 'large', PROJECT_ACTIONS.ARCHIVE);
      expect(said()).toContain('up to 100 MB');
      const archive = vi.spyOn(command['archive'], 'make');
      archive.mockResolvedValueOnce(Buffer.alloc(TELEGRAM.FILE_MAX_BYTES + 1));
      await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.ARCHIVE);
      expect(said()).toContain('too big');
      archive.mockRejectedValueOnce(new Error('S3 down'));
      await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.ARCHIVE);
      expect(said()).toContain('Could not make the archive');
      expect(chat.sendDocument).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['none', PROJECT_ACTIONS.CARD],
    ['../x', PROJECT_ACTIONS.DELETE_YES],
    ['gone', PROJECT_ACTIONS.RESTORE],
  ])('%s: a project that is not there', async (name, action) => {
    await seed({ name: 'gone', state: 'deleted', deletedAt: LONG_AGO });
    await command.onButton(MESSAGE, name, action);
    expect(said()).toContain('no longer there');
  });

  it('the bucket cannot be reached: said, for a list and a button', async () => {
    const down = async (): Promise<never> => {
      throw new Error('S3 down');
    };
    await seed();
    fixture.s3.before('ListObjectsV2Command', '', down);
    await command.report();
    expect(said()).toContain('Could not reach the projects');
    fixture.s3.before('GetObjectCommand', '', down);
    await command.onButton(MESSAGE, NAME, PROJECT_ACTIONS.KEEP);
    expect(chat.say).toHaveBeenCalledTimes(2);
  });
});
