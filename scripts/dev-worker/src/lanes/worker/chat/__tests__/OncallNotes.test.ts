import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ONCALL } from '../../../../constants/oncall';
import { WORKER } from '../../../../constants/worker';
import { BestEffort } from '../../../../core/BestEffort';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import { oncallJobsPath } from '../../../../utils/workflows/Oncall';
import { IsolationRunner } from '../../isolation/IsolationRunner';
import { OncallNotes } from '../OncallNotes';
import { WorkerPaths } from '../../session/WorkerPaths';
import { WorkerState } from '../../session/WorkerState';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const MS_PER_HOUR = 3600_000;
const REPO = 'owner/project';
const WORKFLOW = 'oncall.yml';
const BUCKET = 'state-bucket';
const ZONE = 'UTC';
const SENT_STEP = ONCALL.CHAT_STEPS[0];
const RUN_NEW = 301;
const RUN_OLD = 300;
const MESSAGE = 'All checks green.';

/** A completed on-call run `hoursAgo` hours before NOW. */
const run = (id: number, hoursAgo: number) => ({
  id,
  html_url: `https://github.com/${REPO}/actions/runs/${id}`,
  updated_at: new Date(NOW - hoursAgo * MS_PER_HOUR).toISOString(),
});
type Run = ReturnType<typeof run>;

const sentJobs = { jobs: [{ steps: [{ name: SENT_STEP, conclusion: 'success' }] }] };
const unsentJobs = { jobs: [{ steps: [{ name: SENT_STEP, conclusion: 'failure' }] }] };

describe('OncallNotes', () => {
  let oncallDir: string;
  let state: WorkerState;
  let isolation: MockProxy<IsolationRunner>;
  let chat: MockProxy<Chat>;
  let i18n: Translator;
  let notes: OncallNotes;
  /** The message.txt each run's artifact download writes (none: the artifact has no message). */
  let messages: Map<number, string>;

  const bind = (paths: Partial<WorkerPaths>): void => {
    const container = createTestContainer();
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    const zone = new OwnerTimeZone(container.get(Translator));
    zone.set(ZONE);
    container.bind(WorkerState).toInstance(state);
    container.bind(WorkerPaths).toInstance(mock<WorkerPaths>(paths));
    container.bind(IsolationRunner).toInstance(isolation);
    container.bind(Chat).toInstance(chat);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(OncallNotes).toSelf();
    i18n = container.get(Translator);
    notes = container.get(OncallNotes);
  };

  /** The GitHub API answers: the runs list, and each run's jobs (sent or not). */
  const github = (runs: Run[], jobs: Map<number, unknown> = new Map()): void => {
    isolation.sh.mockImplementation(async (_cmd, [, path]) => {
      for (const [id, answer] of jobs)
        if (path === oncallJobsPath(REPO, id)) return JSON.stringify(answer);
      if (path.includes('/jobs')) return JSON.stringify(sentJobs);
      return JSON.stringify({ workflow_runs: runs });
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    oncallDir = mkdtempSync(join(tmpdir(), 'oncall-'));
    state = new WorkerState();
    isolation = mock<IsolationRunner>();
    chat = mock<Chat>();
    messages = new Map();
    // Claude's user: rm / mkdir in its home, and gh's download of the artifact
    isolation.claudeSh.mockImplementation(async (cmd, args) => {
      if (cmd === 'rm') rmSync(args[1], { recursive: true, force: true });
      if (cmd === 'mkdir') mkdirSync(args[1], { recursive: true });
      if (cmd === 'gh') {
        const message = messages.get(Number(args[2]));
        if (message !== undefined)
          writeFileSync(join(args[args.length - 1], 'message.txt'), message);
      }
      return '';
    });
    bind({ repo: REPO, oncallWorkflow: WORKFLOW, oncallDir, bucket: BUCKET });
  });

  afterEach(() => {
    useRealTimers();
    rmSync(oncallDir, { recursive: true, force: true });
  });

  it('no on-call workflow: no note, no GitHub call', async () => {
    bind({ repo: REPO, oncallWorkflow: '', oncallDir, bucket: BUCKET });

    expect(await notes.note()).toBeNull();
    expect(isolation.sh).not.toHaveBeenCalled();
  });

  it('a sent report: its artifact and transcript are downloaded and the note quotes its message', async () => {
    github([run(RUN_NEW, 1)]);
    messages.set(RUN_NEW, `  ${MESSAGE}\n`);
    const dir = join(oncallDir, String(RUN_NEW));
    mkdirSync(dir);
    writeFileSync(join(dir, 'stale.txt'), 'left by an earlier download');

    const note = await notes.note();

    expect(existsSync(join(dir, 'stale.txt'))).toBe(false);
    expect(isolation.claudeSh).toHaveBeenCalledWith('gh', [
      'run',
      'download',
      String(RUN_NEW),
      '-R',
      REPO,
      '-n',
      'oncall',
      '-D',
      dir,
    ]);
    expect(isolation.awsClaude).toHaveBeenCalledWith(
      's3',
      'cp',
      '--quiet',
      `s3://${BUCKET}/oncall/${RUN_NEW}/claude-transcript.jsonl`,
      join(dir, 'claude-transcript.jsonl')
    );
    expect(note).toMatch(/^\[On-call report sent/);
    expect(note).toContain(`last ${ONCALL.MAX_AGE_MS / MS_PER_HOUR} h`);
    expect(note).toContain(`Message sent to the owner:\n${MESSAGE}\n`);
    expect(note).toContain(`is in ${dir} `);
    expect(chat.say).toHaveBeenCalledWith(
      i18n.t('worker.oncallLoaded', {
        when: new Date(run(RUN_NEW, 1).updated_at).toLocaleString(i18n.locale, { timeZone: ZONE }),
      })
    );
    expect(state.meta?.oncallHandled).toEqual([RUN_NEW]);
  });

  it('several reports: oldest first; an artifact with no message says the job broke', async () => {
    github([run(RUN_NEW, 1), run(RUN_OLD, 2)]);
    messages.set(RUN_OLD, MESSAGE);

    const note = await notes.note();

    expect(note).toMatch(/^\[On-call reports sent/);
    const oldAt = note?.indexOf(`runs/${RUN_OLD} `) ?? -1;
    const newAt = note?.indexOf(`runs/${RUN_NEW} `) ?? -1;
    expect(oldAt).toBeGreaterThan(0);
    expect(newAt).toBeGreaterThan(oldAt);
    expect(note).toContain('(no message.txt in the artifact');
  });

  it('a long message is clipped', async () => {
    github([run(RUN_NEW, 1)]);
    messages.set(RUN_NEW, 'x'.repeat(WORKER.ONCALL_MESSAGE_MAX_CHARS + 1));

    const note = await notes.note();

    expect(note).toContain(`\n${'x'.repeat(WORKER.ONCALL_MESSAGE_MAX_CHARS)}\n`);
    expect(note).not.toContain('x'.repeat(WORKER.ONCALL_MESSAGE_MAX_CHARS + 1));
  });

  it('no state bucket: no transcript download', async () => {
    bind({ repo: REPO, oncallWorkflow: WORKFLOW, oncallDir, bucket: '' });
    github([run(RUN_NEW, 1)]);

    expect(await notes.note()).not.toBeNull();
    expect(isolation.awsClaude).not.toHaveBeenCalled();
  });

  it('a run whose report did not reach the chat: remembered as handled, no note', async () => {
    github([run(RUN_NEW, 1)], new Map([[RUN_NEW, unsentJobs]]));

    expect(await notes.note()).toBeNull();
    expect(state.meta?.oncallHandled).toEqual([RUN_NEW]);
    expect(isolation.claudeSh).not.toHaveBeenCalled();
    expect(chat.say).not.toHaveBeenCalled();
  });

  it('runs handled before or older than the window are skipped', async () => {
    state.patchMeta({ oncallHandled: [RUN_NEW] });
    const tooOld = ONCALL.MAX_AGE_MS / MS_PER_HOUR + 1;
    github([run(RUN_NEW, 1), run(RUN_OLD, tooOld)]);

    expect(await notes.note()).toBeNull();
    expect(isolation.sh).toHaveBeenCalledTimes(1);
    expect(state.meta?.oncallHandled).toEqual([RUN_NEW]);
  });

  it(`at most ${ONCALL.REPORTS_MAX} reports; the older runs are handled unchecked`, async () => {
    const runs = Array.from({ length: ONCALL.REPORTS_MAX + 1 }, (_, i) => run(RUN_NEW - i, i + 1));
    github(runs);

    const note = await notes.note();

    const ids = runs.map((r) => r.id);
    expect(state.meta?.oncallHandled).toEqual(ids);
    // the runs list and the jobs of each reported run
    expect(isolation.sh).toHaveBeenCalledTimes(ONCALL.REPORTS_MAX + 1);
    expect(note).not.toContain(`runs/${ids[ONCALL.REPORTS_MAX]} `);
  });

  it(`remembers the newest ${WORKER.ONCALL_HANDLED_MAX} handled runs`, async () => {
    const earlier = Array.from({ length: WORKER.ONCALL_HANDLED_MAX }, (_, i) => i + 1);
    state.patchMeta({ oncallHandled: earlier });
    github([run(RUN_NEW, 1)], new Map([[RUN_NEW, unsentJobs]]));

    await notes.note();

    expect(state.meta?.oncallHandled).toEqual([...earlier.slice(1), RUN_NEW]);
  });

  it(`checks at most once in ${ONCALL.CHECK_INTERVAL_MS} ms`, async () => {
    github([]);

    await notes.note();
    expect(await notes.note()).toBeNull();
    expect(isolation.sh).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ONCALL.CHECK_INTERVAL_MS);
    await notes.note();
    expect(isolation.sh).toHaveBeenCalledTimes(2);
  });

  it('a runs answer with no list: no note', async () => {
    isolation.sh.mockResolvedValue('{}');

    expect(await notes.note()).toBeNull();
    expect(state.meta?.oncallHandled).toEqual([]);
  });
});
