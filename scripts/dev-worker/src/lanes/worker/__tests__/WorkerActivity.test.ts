import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { WORKER, WORKER_KEYS } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { CHAT_LOG_KEY } from '../../../services/chat/ChatLog';
import { Interactions, type PendingEntry } from '../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { createTestContainer, EXAMPLE_REPO, must, useRealTimers } from '../../../test-utils';
import { appendChatLog, chatLogEntry } from '../../../utils/state/ChatLogEntries';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerState } from '../session/WorkerState';
import { bindMemoryStateStore, type MemoryStateBucket } from './__mocks__/WorkerSettings.mock';

/** Wednesday 2026-12-02, 16:00 UTC (17:00 in Warsaw, the default zone). */
const NOW = Date.parse('2026-12-02T16:00:00Z');
const MINUTE_MS = 60_000;
const STEPS = 3;
const TASK_ID = 'task_1';
const AGENT_ID = 'agent_1';
const ENDED_AGENT_ID = 'agent_2';
const PR_NUMBER = '7';
const PR_URL = `https://github.com/${EXAMPLE_REPO}/pull/${PR_NUMBER}`;
const PURPOSE = 'Fix the failing test';
const STEP = 'Running the tests';
const TEXT_TARGET: PendingEntry = { id: 'p1', kind: 'question', takesText: true };

/** A chat log entry `minutes` after NOW. */
const at = (minutes: number) => new Date(NOW + minutes * MINUTE_MS);

describe('WorkerActivity', () => {
  let state: WorkerState;
  let store: MemoryStateBucket;
  let interactions: MockProxy<Interactions>;
  let activity: WorkerActivity;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    store = bindMemoryStateStore(container);
    state = new WorkerState();
    interactions = mock<Interactions>();
    container.bind(WorkerState).toInstance(state);
    container.bind(Interactions).toInstance(interactions);
    container.bind(OwnerTimeZone).toInstance(new OwnerTimeZone(container.get(Translator)));
    container.bind(WorkerActivity).toSelf();
    activity = container.get(WorkerActivity);
  });

  afterEach(useRealTimers);

  const progressWritten = () => store.putCount(WORKER_KEYS.PROGRESS);

  it('publishActivity: the last answer, whether a turn runs and whether the worker stops', async () => {
    state.stopping = true;

    activity.publishActivity(true);
    await activity['activityWrites'];

    expect(store.json(WORKER_KEYS.ACTIVITY)).toEqual({
      lastAnswerAt: state.lastAnswerAt,
      turnActive: true,
      stopping: true,
    });
  });

  it('publishActivity: writes run in order, the newest state lands last', async () => {
    activity.publishActivity(true);
    activity.publishActivity(false);
    await activity['activityWrites'];

    expect(store.json(WORKER_KEYS.ACTIVITY)).toMatchObject({ turnActive: false });
    expect(store.putCount(WORKER_KEYS.ACTIVITY)).toBe(2);
  });

  describe('the progress record', () => {
    it('idle: no turn, no tasks', () => {
      expect(activity.currentProgress()).toMatchObject({
        worker: 'starting',
        turnActive: false,
        awaitingAnswer: false,
        purpose: null,
        step: null,
        steps: 0,
        backgroundTasks: [],
        agents: [],
      });
    });

    it('a turn: its purpose and step, the background tasks with their commands, the running subagents', () => {
      state.workerState = 'running';
      state.turn = { progress: null, started: NOW, steps: STEPS, lastEdit: NOW };
      state.turnPurpose = PURPOSE;
      state.currentStep = STEP;
      state.backgroundTasks.set(TASK_ID, { type: 'bash', description: 'wait', since: NOW });
      state.recordedTasks.set(TASK_ID, { command: `gh pr checks --watch ${PR_URL}` });
      const agent = { type: 'general', toolUseId: null, since: NOW };
      state.agents.set(AGENT_ID, { ...agent, description: 'Review', ended: false });
      state.agents.set(ENDED_AGENT_ID, { ...agent, description: 'Old', ended: 'completed' });
      interactions.getTextTarget.mockReturnValue(TEXT_TARGET);

      expect(activity.currentProgress()).toMatchObject({
        worker: 'running',
        turnActive: true,
        awaitingAnswer: true,
        purpose: PURPOSE,
        step: STEP,
        steps: STEPS,
        backgroundTasks: [
          { id: TASK_ID, type: 'bash', description: 'wait', since: at(0).toISOString() },
        ],
        waitingOn: [{ kind: 'pr', id: PR_NUMBER, url: PR_URL }],
        agents: [{ description: 'Review', since: at(0).toISOString() }],
      });
    });

    it('uploadProgress: written; the same content again (only its time changed) is skipped unless forced', async () => {
      await activity.uploadProgress(activity.currentProgress());
      expect(progressWritten()).toBe(1);
      expect(store.json(WORKER_KEYS.PROGRESS)).toMatchObject({
        updatedAt: at(0).toISOString(),
        worker: 'starting',
      });

      vi.setSystemTime(at(1));
      await activity.uploadProgress(activity.currentProgress());
      expect(progressWritten()).toBe(1);

      await activity.uploadProgress(activity.currentProgress(), { force: true });
      expect(progressWritten()).toBe(2);
      expect(store.json(WORKER_KEYS.PROGRESS)).toMatchObject({ updatedAt: at(1).toISOString() });
    });

    it('scheduleProgress: one write after the debounce, however many changes', async () => {
      activity.scheduleProgress();
      state.workerState = 'running';
      activity.scheduleProgress();
      expect(progressWritten()).toBe(0);

      await vi.advanceTimersByTimeAsync(WORKER.PROGRESS_DEBOUNCE_MS);
      await activity['progressWrites'];

      expect(progressWritten()).toBe(1);
      expect(store.json(WORKER_KEYS.PROGRESS)).toMatchObject({ worker: 'running' });
    });

    it('writeProgressNow: at once, and the pending debounced write is dropped', async () => {
      activity.scheduleProgress();
      state.workerState = 'stopping';

      await activity.writeProgressNow();
      expect(progressWritten()).toBe(1);
      expect(store.json(WORKER_KEYS.PROGRESS)).toMatchObject({ worker: 'stopping' });

      await vi.runAllTimersAsync();
      expect(progressWritten()).toBe(1);
    });

    it('writeProgressNow with nothing pending', async () => {
      await activity.writeProgressNow();

      expect(progressWritten()).toBe(1);
    });
  });

  describe('fastLaneNote', () => {
    const log = (...entries: ReturnType<typeof chatLogEntry>[]) =>
      entries.reduce<string>((content, entry) => appendChatLog(content, entry), '');

    it('no chat log: none', async () => {
      expect(await activity.fastLaneNote()).toBeNull();
    });

    it("what the fast lane said after the worker's own last line, once", async () => {
      const before = chatLogEntry('fast-lane', 'Seen before this run', { now: at(-2) });
      const workerLine = chatLogEntry('worker', 'Done', { now: at(-1) });
      const question = chatLogEntry('owner', 'What time is it?', {
        lane: 'fast-lane',
        kind: 'voice',
        now: at(1),
      });
      const answer = chatLogEntry('fast-lane', 'It is five', { now: at(2) });
      store.write(CHAT_LOG_KEY, log(before, workerLine, question, answer));

      const note = must(await activity.fastLaneNote());

      expect(note).toContain(question.text);
      expect(note).toContain(answer.text);
      expect(note).toContain('owner (voice)');
      expect(note).not.toContain(before.text);

      // Nothing new since: no note
      expect(await activity.fastLaneNote()).toBeNull();

      const later = chatLogEntry('fast-lane', 'Later answer', { now: at(3) });
      store.write(CHAT_LOG_KEY, log(before, workerLine, question, answer, later));
      const next = must(await activity.fastLaneNote());
      expect(next).toContain(later.text);
      expect(next).not.toContain(answer.text);
    });

    it('the worker never wrote to the log: everything the fast lane said', async () => {
      const answer = chatLogEntry('fast-lane', 'An answer', { now: at(1) });
      store.write(CHAT_LOG_KEY, log(answer));

      expect(await activity.fastLaneNote()).toContain(answer.text);
    });
  });
});
