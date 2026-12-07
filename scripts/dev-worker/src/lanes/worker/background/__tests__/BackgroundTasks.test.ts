import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { WORKER_KEYS } from '../../../../constants/worker';
import { Translator } from '../../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { TelegramMessage } from '../../../../types/telegram';
import {
  backgroundRestoreHtml,
  backgroundRestoreKeyboard,
} from '../../../../utils/background/BackgroundKeyboards';
import { restoreNote, type BackgroundRecord } from '../../../../utils/background/BackgroundRecords';
import { DEFAULT_TIME_ZONE } from '../../../../utils/Settings';
import { BackgroundTasks, type SdkTask } from '../BackgroundTasks';
import { elapsedText } from '../../turns/WorkerText';
import { bindBackgroundTasks, type BackgroundTasksMocks } from './__mocks__/BackgroundTasks.mock';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const EARLIER = NOW - 60_000;
const LATER_MS = 5_000;
const SESSION_ID = 'session-1';
const PURPOSE = 'Run the tests';
const OTHER_PURPOSE = 'Check the deploy';
const OFFER_ID = 'offer-1';
const OFFER_MESSAGE_ID = 42;
const BUTTON_MESSAGE_ID = 43;
const BASH_ID = 'bash-1';
const AGENT_ID = 'agent-1';
const TOOL_USE_ID = 'toolu-1';
const COMMAND = 'npm test';
const TESTS = 'unit tests';
const REVIEW = 'Review the diff';
const EXPLORE = 'Explore';
const OUT_OF_RANGE = '7';

const key = (taskId: string): string => `${WORKER_KEYS.BACKGROUND_PREFIX}${taskId}.json`;
const bash = (extra: Partial<SdkTask> = {}): SdkTask => ({
  task_id: BASH_ID,
  task_type: 'local_bash',
  description: TESTS,
  ...extra,
});
const agent = (extra: Partial<SdkTask> = {}): SdkTask => ({
  task_id: AGENT_ID,
  task_type: 'local_agent',
  description: REVIEW,
  subagent_type: EXPLORE,
  ...extra,
});

const shellRecord: BackgroundRecord = {
  taskId: BASH_ID,
  taskType: 'local_bash',
  tool: 'Bash',
  description: TESTS,
  command: COMMAND,
  purpose: PURPOSE,
  startedAt: '2026-12-06T10:00:00.000Z',
};
const agentRecord: BackgroundRecord = {
  taskId: AGENT_ID,
  taskType: 'local_agent',
  description: REVIEW,
  prompt: REVIEW,
  purpose: OTHER_PURPOSE,
  startedAt: '2026-12-06T09:00:00.000Z',
};

describe('BackgroundTasks', () => {
  let mocks: BackgroundTasksMocks;
  let i18n: Translator;
  let background: BackgroundTasks;

  const setUp = (objects: Record<string, unknown> = {}): void => {
    const container = createTestContainer();
    mocks = bindBackgroundTasks(container, objects);
    i18n = container.get(Translator);
    background = container.get(BackgroundTasks);
  };
  /** All queued S3 record writes done. */
  const written = (): Promise<void> => background['recordWrites'];
  const stored = (taskId: string): BackgroundRecord | null => {
    const text = mocks.bucket.read(key(taskId));
    return text === null ? null : (JSON.parse(text) as BackgroundRecord);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    setUp();
  });

  afterEach(() => useRealTimers());

  describe('onTasksChanged', () => {
    it('shows the live tasks by kind, keeping when each started, and schedules the progress record', () => {
      mocks.state.backgroundTasks.set(BASH_ID, {
        type: 'bash',
        description: TESTS,
        since: EARLIER,
      });

      background.onTasksChanged([bash(), agent({ description: undefined })]);

      expect([...mocks.state.backgroundTasks]).toEqual([
        [BASH_ID, { type: 'bash', description: TESTS, since: EARLIER }],
        [AGENT_ID, { type: `agent (${EXPLORE})`, description: '', since: NOW }],
      ]);
      expect(mocks.activity.scheduleProgress).toHaveBeenCalled();
    });

    it("records a new main-thread task in S3 with its tool call and the turn's purpose", async () => {
      mocks.state.turnPurpose = PURPOSE;
      mocks.state.patchMeta({ sessionId: SESSION_ID });
      mocks.state.taskStarts.set(BASH_ID, { tool_use_id: TOOL_USE_ID });
      mocks.state.toolCalls.set(TOOL_USE_ID, {
        name: 'Bash',
        input: { command: COMMAND, run_in_background: true },
      });

      background.onTasksChanged([bash()]);
      await written();

      expect(stored(BASH_ID)).toMatchObject({
        taskId: BASH_ID,
        taskType: 'local_bash',
        tool: 'Bash',
        description: TESTS,
        command: COMMAND,
        purpose: PURPOSE,
        sessionId: SESSION_ID,
      });
      expect(mocks.state.recordedTasks.has(BASH_ID)).toBe(true);
    });

    it('a shell task with no start: the newest background call with its description', async () => {
      const older = 'npm run old';
      mocks.state.toolCalls.set('toolu-a', {
        name: 'Bash',
        input: { command: older, description: TESTS, run_in_background: true },
      });
      mocks.state.toolCalls.set('toolu-b', {
        name: 'Bash',
        input: { command: COMMAND, description: TESTS, run_in_background: true },
      });
      mocks.state.toolCalls.set('toolu-c', {
        name: 'Bash',
        input: { command: 'ls', description: TESTS },
      });

      background.onTasksChanged([bash()]);
      await written();

      expect(stored(BASH_ID)?.command).toBe(COMMAND);
    });

    it("ambient tasks and a subagent's own tasks are not recorded", async () => {
      background.onTasksChanged([bash({ ambient: true }), agent({ parent_task_id: 'parent' })]);
      await written();

      expect(mocks.bucket.objects.size).toBe(0);
      expect(mocks.state.backgroundTasks.size).toBe(2);
    });

    it('a recorded task is written once; a finished one is deleted', async () => {
      background.onTasksChanged([bash()]);
      await written();
      const first = stored(BASH_ID);
      vi.advanceTimersByTime(LATER_MS);

      background.onTasksChanged([bash(), agent()]);
      await written();
      expect(stored(BASH_ID)).toEqual(first);
      expect(stored(AGENT_ID)).not.toBeNull();

      background.onTasksChanged([agent()]);
      await written();
      expect(stored(BASH_ID)).toBeNull();
      expect(mocks.state.recordedTasks.has(BASH_ID)).toBe(false);
    });

    it('while stopping the records stay, to be offered at the next start', async () => {
      background.onTasksChanged([bash()]);
      await written();
      mocks.state.stopping = true;

      background.onTasksChanged([]);
      await written();

      expect(stored(BASH_ID)).not.toBeNull();
      expect(mocks.state.backgroundTasks.size).toBe(0);
    });
  });

  describe('onSessionLost', () => {
    it('forgets the tasks and offers the recorded ones for restoring', () => {
      mocks.interactions.newPendingId.mockReturnValue(OFFER_ID);
      background.onTasksChanged([bash()]);

      background.onSessionLost();

      expect(mocks.state.backgroundTasks.size).toBe(0);
      expect(mocks.state.recordedTasks.size).toBe(0);
      const [html, keyboard] = mocks.chat.sayHtml.mock.calls[0];
      expect(html).toContain(i18n.t('keyboards.restoreHeadOffer'));
      expect(html).toContain(TESTS);
      expect(keyboard?.inline_keyboard[0][0].callback_data).toContain(OFFER_ID);
    });

    it('nothing recorded: no offer', () => {
      background.onSessionLost();

      expect(mocks.chat.sayHtml).not.toHaveBeenCalled();
    });
  });

  describe('saved', () => {
    it('the records of earlier runs with their keys, oldest first; an unreadable one is skipped', async () => {
      setUp({
        [key(BASH_ID)]: shellRecord,
        [key(AGENT_ID)]: agentRecord,
        [key('broken')]: '{not json',
      });

      const records = await background.saved();

      expect(records).toEqual([
        { ...agentRecord, key: key(AGENT_ID) },
        { ...shellRecord, key: key(BASH_ID) },
      ]);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(key('broken')),
        expect.anything()
      );
    });
  });

  describe('the restore offer', () => {
    const offer = async (records = [shellRecord, agentRecord]): Promise<void> => {
      mocks.interactions.newPendingId.mockReturnValue(OFFER_ID);
      mocks.chat.sayHtml.mockResolvedValue(mock<TelegramMessage>({ message_id: OFFER_MESSAGE_ID }));
      await background.offerRestore(
        records,
        records.map((record) => record.taskId ?? '')
      );
    };

    it('remembers the message of the offer (none when it could not be sent)', async () => {
      await offer();
      expect(background['offers'].get(OFFER_ID)?.messageId).toBe(OFFER_MESSAGE_ID);

      mocks.bestEffort.run.mockResolvedValueOnce(undefined);
      await offer();
      expect(background['offers'].get(OFFER_ID)?.messageId).toBeNull();
    });

    it('a button of an offer no longer open: its buttons go, one line', async () => {
      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, 'all');

      expect(mocks.chat.editButtons).toHaveBeenCalledWith(BUTTON_MESSAGE_ID);
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.questionStale'));
    });

    it('a task button toggles it; an index outside the offer does nothing', async () => {
      await offer();

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, '1');
      expect(mocks.chat.editHtml).toHaveBeenLastCalledWith(
        BUTTON_MESSAGE_ID,
        expect.any(String),
        backgroundRestoreKeyboard(i18n, OFFER_ID, [shellRecord, agentRecord], new Set([1]))
      );

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, OUT_OF_RANGE);
      expect(background['offers'].get(OFFER_ID)?.picked).toEqual(new Set([1]));

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, '1');
      expect(background['offers'].get(OFFER_ID)?.picked).toEqual(new Set());
    });

    it('"picked" with nothing picked: the offer stays open', async () => {
      await offer();

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, 'picked');

      expect(background['offers'].has(OFFER_ID)).toBe(true);
      expect(mocks.chat.editHtml).not.toHaveBeenCalled();
    });

    it('"none": the offer closes, the records are deleted, nothing restored', async () => {
      setUp({ [key(BASH_ID)]: shellRecord, [key(AGENT_ID)]: agentRecord });
      await offer();
      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, '0');

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, 'none');
      await written();

      expect(mocks.chat.editHtml).toHaveBeenLastCalledWith(
        BUTTON_MESSAGE_ID,
        expect.stringContaining(i18n.t('keyboards.restoreHeadNone'))
      );
      expect(mocks.bucket.objects.size).toBe(0);
      expect(mocks.input.send).not.toHaveBeenCalled();
      expect(background['offers'].has(OFFER_ID)).toBe(false);
    });

    it('"all" while Claude is idle: a new turn restores every task, for their purposes', async () => {
      await offer([shellRecord, agentRecord, { ...shellRecord, taskId: 'bash-2' }]);

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, 'all');

      const chosen = [shellRecord, agentRecord, { ...shellRecord, taskId: 'bash-2' }];
      expect(mocks.chat.editHtml).toHaveBeenLastCalledWith(
        BUTTON_MESSAGE_ID,
        backgroundRestoreHtml(i18n, chosen, {
          picked: new Set([0, 1, 2]),
          decision: 'restore',
          timeZone: DEFAULT_TIME_ZONE,
        })
      );
      expect(mocks.state.turnPurpose).toBe(`${PURPOSE}\n---\n${OTHER_PURPOSE}`);
      expect(mocks.input.send).toHaveBeenCalledWith(restoreNote(chosen));
      expect(mocks.turns.ensureTurn).toHaveBeenCalled();
    });

    it('the picked tasks during a turn: sent for its next step', async () => {
      await offer();
      mocks.state.turn = { progress: null, started: NOW, steps: 0, lastEdit: NOW };
      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, '1');

      await background.onRestoreButton(BUTTON_MESSAGE_ID, OFFER_ID, 'picked');

      expect(mocks.input.send).toHaveBeenCalledWith(restoreNote([agentRecord]), 'next');
      expect(mocks.turns.ensureTurn).not.toHaveBeenCalled();
    });
  });

  describe('report (/background)', () => {
    it('Claude free, no tasks', async () => {
      await background.report();

      expect(mocks.chat.say).toHaveBeenCalledWith(
        [i18n.t('worker.claudeFree'), i18n.t('worker.noBackgroundTasks')].join('\n')
      );
    });

    it('Claude busy: a numbered line per task with how long it runs', async () => {
      mocks.state.turn = { progress: null, started: NOW, steps: 0, lastEdit: NOW };
      background.onTasksChanged([bash(), agent({ description: '' })]);
      vi.advanceTimersByTime(LATER_MS);

      await background.report();

      expect(mocks.chat.say).toHaveBeenCalledWith(
        [
          i18n.t('worker.claudeBusy'),
          i18n.t('worker.backgroundTasks', { count: 2 }),
          `1. bash · ${TESTS} · ${elapsedText(NOW)}`,
          `2. agent (${EXPLORE}) · ${i18n.t('worker.noDescription')} · ${elapsedText(NOW)}`,
        ].join('\n')
      );
    });
  });

  describe('stop', () => {
    it('an unknown task: gone', async () => {
      mocks.state.session = mock<Query>();

      await background.stop(BASH_ID);

      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.backgroundTaskGone'));
    });

    it('no session: gone', async () => {
      background.onTasksChanged([bash()]);

      await background.stop(BASH_ID);

      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.backgroundTaskGone'));
    });

    it('stops the task through the session, one line named by its description or kind', async () => {
      const session = mock<Query>();
      mocks.state.session = session;
      background.onTasksChanged([bash(), agent({ description: '' })]);

      await background.stop(BASH_ID);
      await background.stop(AGENT_ID);

      expect(session.stopTask).toHaveBeenCalledWith(BASH_ID);
      expect(mocks.chat.say).toHaveBeenNthCalledWith(
        1,
        i18n.t('worker.backgroundTaskStopped', { name: TESTS })
      );
      expect(mocks.chat.say).toHaveBeenNthCalledWith(
        2,
        i18n.t('worker.backgroundTaskStopped', { name: `agent (${EXPLORE})` })
      );
    });

    it('a failed stop: the reason in the chat', async () => {
      const session = mock<Query>();
      session.stopTask.mockRejectedValue(new Error('socket hang up'));
      mocks.state.session = session;
      background.onTasksChanged([bash()]);

      await background.stop(BASH_ID);

      expect(mocks.chat.say).toHaveBeenCalledWith(
        i18n.t('worker.backgroundTaskStopFailed', {
          reason: i18n.t('chat.reasonWithDetails', { reason: i18n.t('chat.reasonNetwork') }),
        })
      );
      expect(mocks.logger.warn).toHaveBeenCalled();
    });
  });
});
