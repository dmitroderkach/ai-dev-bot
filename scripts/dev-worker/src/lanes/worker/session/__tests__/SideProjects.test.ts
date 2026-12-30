import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { PROJECTS } from '../../../../constants/projects';
import { BestEffort } from '../../../../core/BestEffort';
import { FailureReporter } from '../../../../core/FailureReporter';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { ProjectMessages } from '../../../../services/projects/ProjectMessages';
import {
  projectRecord,
  projectsFixture,
  type ProjectsFixture,
} from '../../../../services/projects/__tests__/__mocks__/Projects.mock';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { ProjectSyncReport } from '../../../../types/projects';
import { IsolationRunner } from '../../isolation/IsolationRunner';
import { SideProjects } from '../SideProjects';
import { WorkerPaths } from '../WorkerPaths';

const NAME = 'video';
const LONG_AGO = '2020-01-01T00:00:00.000Z';
const LIMIT = 500 * 1024 * 1024;
const WAIT_MS = PROJECTS.STOP_WAIT_MS;
const NOTHING: ProjectSyncReport = { results: [], notices: [] };
const FAILED: ProjectSyncReport = {
  results: [{ folder: NAME, name: NAME, status: 'failed', error: 'aws s3 sync: AccessDenied' }],
  notices: [],
};
const SAVED: ProjectSyncReport = {
  results: [{ folder: NAME, name: NAME, status: 'saved' }],
  notices: [],
};

describe('SideProjects', () => {
  let fixture: ProjectsFixture;
  let projects: SideProjects;
  let isolation: MockProxy<IsolationRunner>;
  let failures: MockProxy<FailureReporter>;
  let chat: MockProxy<Chat>;

  const said = (): string[] => chat.say.mock.calls.map(([text]) => String(text));
  /** The answers of the `project sync --json` runs, in order. */
  const answers = (...reports: (ProjectSyncReport | Error | string)[]): void => {
    for (const report of reports) {
      if (report instanceof Error) isolation.claudeSh.mockRejectedValueOnce(report);
      else
        isolation.claudeSh.mockResolvedValueOnce(
          typeof report === 'string' ? report : JSON.stringify(report)
        );
    }
  };
  /** One save and its report. */
  const save = async (): Promise<void> => {
    projects.schedule();
    await projects.settle(WAIT_MS);
  };

  beforeEach(() => {
    const container = createTestContainer();
    fixture = projectsFixture(container);
    isolation = mock<IsolationRunner>();
    failures = mock<FailureReporter>();
    chat = mock<Chat>();
    const bestEffort = new BestEffort(failures);
    container.bind(IsolationRunner).toInstance(isolation);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(Chat).toInstance(chat);
    container.bind(OwnerTimeZone).toSelf();
    container.bind(ProjectMessages).toSelf();
    container.bind(WorkerPaths).toInstance(mock<WorkerPaths>({ home: join(fixture.root, '..') }));
    container.bind(SideProjects).toSelf();
    projects = container.get(SideProjects);
  });

  afterEach(() => useRealTimers());

  describe('the start', () => {
    it('reads the records only: the index of the prompt without deleted projects', async () => {
      await fixture.store.create(projectRecord({ state: 'kept', expiresAt: undefined }));
      await fixture.store.create(
        projectRecord({ name: 'old', state: 'deleted', deletedAt: new Date().toISOString() })
      );
      await projects.load();
      const note = projects.promptNote();
      expect(note).toContain('project open <name>');
      expect(note).toMatch(
        /^- video: Milky Way video\. A zoom from space to the street\. \(kept, changed \d{4}-\d\d-\d\d\)$/m
      );
      expect(note).not.toContain('old');
      expect(isolation.claudeSh).not.toHaveBeenCalled();
    });

    it('no projects: nothing in the prompt, nothing said', async () => {
      await projects.load();
      await projects.afterStart();
      expect(projects.promptNote()).toBe('');
      expect(chat.say).not.toHaveBeenCalled();
    });

    it('expired drafts are deleted and told once, projects past their 30 days removed', async () => {
      await fixture.store.create(projectRecord({ expiresAt: LONG_AGO }));
      await fixture.store.create(
        projectRecord({ name: 'gone', state: 'deleted', deletedAt: LONG_AGO })
      );
      await projects.load();
      expect(projects.promptNote()).toBe('');
      expect(chat.say).not.toHaveBeenCalled();
      await projects.afterStart();
      await projects.afterStart();
      expect(said()).toEqual([
        expect.stringMatching(/1 draft .* expired: Milky Way video.*30 days/),
      ]);
      expect(fixture.record(NAME)?.state).toBe('deleted');
      expect(fixture.record('gone')).toBeNull();
    });

    it('the bucket cannot be read: reported, the start goes on without an index', async () => {
      fixture.s3.before('ListObjectsV2Command', '', async () => {
        throw new Error('S3 down');
      });
      await expect(projects.load()).resolves.toBeUndefined();
      expect(failures.bestEffortFailed).toHaveBeenCalledTimes(1);
      expect(projects.promptNote()).toBe('');
    });
  });

  describe('the saves', () => {
    it('no folder and nothing to tell: the command is not started', async () => {
      await save();
      mkdirSync(join(fixture.root, PROJECTS.STATE_DIR), { recursive: true });
      await save();
      expect(isolation.claudeSh).not.toHaveBeenCalled();
      // A project closed since the last save still has something to tell
      writeFileSync(join(fixture.root, PROJECTS.STATE_DIR, PROJECTS.NOTICES_FILE), '[]');
      answers(NOTHING);
      await save();
      expect(isolation.claudeSh).toHaveBeenCalledWith('project', ['sync', '--json'], {
        timeout: PROJECTS.SYNC_TIMEOUT_MS,
      });
    });

    it('one at a time; those asked for meanwhile make one more', async () => {
      fixture.write(`${NAME}/a.py`, 'a');
      let end: (output: string) => void = () => undefined;
      isolation.claudeSh.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
      answers(SAVED);
      projects.schedule();
      projects.schedule();
      projects.schedule();
      expect(isolation.claudeSh).toHaveBeenCalledTimes(1);
      end(JSON.stringify(SAVED));
      expect(await projects.settle(WAIT_MS)).toBe(true);
      expect(isolation.claudeSh).toHaveBeenCalledTimes(2);
      expect(chat.say).not.toHaveBeenCalled();
    });

    it('a new draft, another name, files over the limit and secrets are told', async () => {
      fixture.write(`${NAME}/a.py`, 'a');
      const until = '2027-01-06T10:00:00Z';
      const heldBack = {
        limit: LIMIT,
        files: 1,
        bytes: LIMIT,
        largest: [{ name: 'out', bytes: LIMIT }],
      };
      answers({
        results: [],
        notices: [
          { folder: NAME, name: NAME, title: 'Zoom', createdUntil: until, secrets: ['.env'] },
          { folder: NAME, name: 'video-2', title: 'x', createdUntil: until, askLimit: heldBack },
        ],
      });
      await save();
      expect(said()).toEqual([
        expect.stringMatching(/“Zoom” is saved as a draft until 6 Jan/),
        expect.stringMatching(/look like secrets .*: \.env/),
        expect.stringMatching(/saved as “video-2”: “video” is another project/),
      ]);
      const [question, keyboard] = chat.sayHtml.mock.calls[0];
      expect(question).toMatch(/“video-2” is over 500 MB.*out \(500 MB\)/);
      expect(JSON.stringify(keyboard)).toContain('f|proj:video-2:big');
    });

    it('a project that fails is counted each time and told once, again only after it worked', async () => {
      fixture.write(`${NAME}/a.py`, 'a');
      answers(FAILED, FAILED, SAVED, FAILED);
      for (let i = 0; i < 4; i++) await save();
      expect(failures.bestEffortFailed).toHaveBeenCalledTimes(3);
      expect(said()).toHaveLength(2);
      expect(said()[0]).toMatch(/“video” is not saved/);
      // In plain words, never the raw command
      expect(said()[0]).not.toContain('aws');
    });

    it('the command missing or answering nonsense: told once, the next save tries again', async () => {
      fixture.write(`${NAME}/a.py`, 'a');
      answers(new Error('spawn project ENOENT'), 'no JSON', SAVED, new Error('exit 1'));
      for (let i = 0; i < 4; i++) await save();
      expect(said()).toHaveLength(2);
      expect(said()[0]).toMatch(/side projects of this run are not saved/);
    });
  });

  it('the stop waits for a save on its way, and not longer than its time', async () => {
    vi.useFakeTimers();
    expect(await projects.settle(WAIT_MS)).toBe(true);
    fixture.write(`${NAME}/a.py`, 'a');
    isolation.claudeSh.mockReturnValueOnce(new Promise(() => undefined));
    projects.schedule();
    expect(projects.busy()).toBe(true);
    const settled = projects.settle(WAIT_MS);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await settled).toBe(false);
    await projects.tellUnfinished();
    expect(said()).toEqual([expect.stringMatching(/did not end before the stop/)]);
    // One that hangs does not keep an idle worker up for good
    await vi.advanceTimersByTimeAsync(PROJECTS.SYNC_TIMEOUT_MS);
    expect(projects.busy()).toBe(false);
  });
});
