import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUTTON_TEXT_MAX } from '../../../../constants/chat';
import { WORKER } from '../../../../constants/worker';
import { Translator } from '../../../../i18n/Translator';
import { mock } from 'vitest-mock-extended';
import { BestEffort } from '../../../../core/BestEffort';
import { FailureReporter } from '../../../../core/FailureReporter';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { TelegramMessage } from '../../../../types/telegram';
import { AgentsView } from '../AgentsView';
import type { SdkTask } from '../BackgroundTasks';
import type { AgentState, AgentView } from '../../session/WorkerState';
import { describeTool } from '../../../../utils/claude/ToolText';
import { elapsedText } from '../../turns/WorkerText';
import {
  AGENTS_HOME,
  AGENTS_REPO_DIR,
  FIRST_CALL_MESSAGE_ID,
  bindAgentsView,
  type AgentsViewMocks,
} from './__mocks__/AgentsView.mock';

const HISTORY_CLI_PATH = '/dist/cli/subagent-history.js';
vi.mock('../../../../utils/PackageFile', () => ({ packageFile: () => HISTORY_CLI_PATH }));

const NOW = Date.parse('2026-12-06T12:00:00Z');
const AGENT_RUN_MS = 60_000;
const TASK = 'task-a';
const OTHER_TASK = 'task-b';
const RUN_1 = 'run-1';
const RUN_2 = 'run-2';
const TOOL_USE = 'toolu-agent';
const DESCRIPTION = 'Review <the> diff';
const OTHER_DESCRIPTION = 'Explore the docs';
const SUBAGENT_TYPE = 'Explore';
const SESSION_ID = 'session-1';
const MESSAGE_ID = 77;
const TOOL_USES = 3;
const BRIEF = 'Look at the diff and report problems.';
const FIRST_TEXT = 'The diff looks fine overall.';
const SECOND_TEXT = 'One test is missing for the new branch.';
const HELD_ANSWER = 'The release is ready.';
/** A long subagent history (more entries than a replay shows). */
const HISTORY_ENTRIES = 25;
const BASH_STEP = { name: 'Bash', input: { command: 'npm test' } };
const READ_STEP = { name: 'Read', input: { file_path: '/home/claude/project/a.ts' } };

const taskStarted = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'system',
  subtype: 'task_started',
  task_type: 'local_agent',
  task_id: TASK,
  description: DESCRIPTION,
  subagent_type: SUBAGENT_TYPE,
  tool_use_id: TOOL_USE,
  run_id: RUN_1,
  ...extra,
});
const notification = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'system',
  subtype: 'task_notification',
  task_id: TASK,
  status: 'completed',
  ...extra,
});
const liveAgent = (extra: Partial<SdkTask> = {}): SdkTask => ({
  task_id: TASK,
  task_type: 'local_agent',
  description: DESCRIPTION,
  ...extra,
});
const text = (value: string) => ({ type: 'text', text: value });
const toolUse = (step: typeof BASH_STEP | typeof READ_STEP) => ({ type: 'tool_use', ...step });
const assistant = (...content: unknown[]) => ({ type: 'assistant', content });
const streamed = (agentId: string, ...content: unknown[]) => ({
  type: 'assistant',
  agent_id: agentId,
  message: { content },
});

describe('AgentsView', () => {
  let mocks: AgentsViewMocks;
  let i18n: Translator;
  let agents: AgentsView;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const container = createTestContainer();
    mocks = bindAgentsView(container);
    i18n = container.get(Translator);
    agents = container.get(AgentsView);
  });

  afterEach(() => useRealTimers());

  const agent = (taskId = TASK): AgentState | undefined => mocks.state.agents.get(taskId);
  /** A running subagent as a foreground start leaves it. */
  const start = (extra: Record<string, unknown> = {}): void =>
    agents.onTaskEvent(taskStarted(extra));
  /** The subagent shown in the chat (its view, with nothing sent yet). */
  const view = (taskId = TASK): AgentView => {
    mocks.state.viewing = {
      taskId,
      steps: [],
      stepsMessage: null,
      texts: [],
      sending: Promise.resolve(),
    };
    return mocks.state.viewing;
  };
  /** The delayed end of a subagent view and all it sent. */
  const viewEnded = async (): Promise<void> => {
    await vi.runAllTimersAsync();
    await Promise.allSettled(mocks.runs);
  };
  /** Everything the view queued went (the replay's spacing run on the fake clock). */
  const allSent = async (): Promise<void> => {
    await vi.runAllTimersAsync();
    await agents.settled();
  };
  const said = (): unknown[] => mocks.chat.say.mock.calls.map(([line]) => line);
  const history = (...messages: unknown[]): void => {
    mocks.isolation.claudeSh.mockResolvedValue(JSON.stringify(messages));
  };

  describe('onTaskEvent', () => {
    it('a foreground start: a running subagent that its Agent tool result ends', () => {
      start();

      expect(agent()).toEqual({
        description: DESCRIPTION,
        type: SUBAGENT_TYPE,
        toolUseId: TOOL_USE,
        since: NOW,
        ended: false,
        runId: RUN_1,
        live: false,
      });
      expect(mocks.activity.scheduleProgress).toHaveBeenCalled();
    });

    it('a background start with no description or type: no tool result to wait for, the defaults', () => {
      start({ is_backgrounded: true, description: '', subagent_type: undefined, run_id: 1 });

      expect(agent()).toMatchObject({
        description: i18n.t('worker.noDescription'),
        type: 'agent',
        toolUseId: null,
        runId: null,
      });
    });

    it('a resumed subagent keeps its first start, runs again under the new run', () => {
      start();
      agents.onTaskEvent(notification());
      Object.assign(agent() ?? {}, { live: true });
      vi.advanceTimersByTime(AGENT_RUN_MS);

      start({
        description: '',
        subagent_type: undefined,
        run_id: RUN_2,
        tool_use_id: 'toolu-send',
      });

      expect(agent()).toMatchObject({
        description: DESCRIPTION,
        type: SUBAGENT_TYPE,
        toolUseId: null,
        since: NOW,
        ended: false,
        runId: RUN_2,
        live: true,
      });
    });

    it('a start of a task that is no subagent is not listed', () => {
      agents.onTaskEvent(taskStarted({ task_type: 'local_bash', subagent_type: undefined }));

      expect(mocks.state.agents.size).toBe(0);
    });

    it('a notification ends the subagent with its summary and steps', () => {
      start();
      vi.advanceTimersByTime(AGENT_RUN_MS);

      agents.onTaskEvent(
        notification({ status: 'failed', summary: FIRST_TEXT, usage: { tool_uses: TOOL_USES } })
      );

      expect(agent()).toMatchObject({
        ended: 'failed',
        summary: FIRST_TEXT,
        toolUses: TOOL_USES,
        endedAt: NOW + AGENT_RUN_MS,
      });
    });

    it('a notification with no details: an empty summary, steps unknown', () => {
      start();

      agents.onTaskEvent(notification());

      expect(agent()).toMatchObject({ ended: 'completed', summary: '', toolUses: null });
    });

    it('a late notification of an earlier run leaves the resumed run going', () => {
      start({ run_id: RUN_2 });

      agents.onTaskEvent(notification({ run_id: RUN_1 }));

      expect(agent()?.ended).toBe(false);
    });

    it('a notification of an unknown task is ignored', () => {
      agents.onTaskEvent(notification());

      expect(mocks.state.agents.size).toBe(0);
    });

    it('the subagent in the chat ends: a line with how it went, then back to the main agent', async () => {
      start();
      view();
      vi.advanceTimersByTime(AGENT_RUN_MS);

      agents.onTaskEvent(notification({ usage: { tool_uses: TOOL_USES } }));
      expect(mocks.chat.say).not.toHaveBeenCalled();
      await viewEnded();

      expect(said()).toEqual([
        `✅ 🤖 ${DESCRIPTION} ${i18n.t('worker.agentCompleted')} · ${i18n.t('worker.agentTook', {
          elapsed: elapsedText(NOW, NOW + AGENT_RUN_MS),
        })}, ${i18n.t('worker.agentToolUses', { count: TOOL_USES })}`,
        i18n.t('worker.mainAgent'),
      ]);
      expect(mocks.state.viewing).toBeNull();
    });

    it.each([
      ['stopped', '⏹', 'worker.agentStopped'],
      ['failed', '🔴', 'worker.agentFailed'],
    ] as const)('a %s subagent in the chat: its icon and verb', async (status, icon, verb) => {
      start();
      view();

      agents.onTaskEvent(notification({ status }));
      await viewEnded();

      expect(said()[0]).toMatch(new RegExp(`^${icon} 🤖 .* ${i18n.t(verb)} · `));
    });

    it('an unknown status: a neutral icon and the status itself', async () => {
      const status = 'killed';
      start();
      view();

      agents.onTaskEvent(notification({ status }));
      await viewEnded();

      expect(said()[0]).toMatch(new RegExp(`^⚪ 🤖 .* ${status} · `));
    });

    it('the owner switched to another agent before the end: no end line', async () => {
      start();
      view();
      agents.onTaskEvent(notification());
      view(OTHER_TASK);

      await viewEnded();

      expect(mocks.chat.say).not.toHaveBeenCalled();
    });
  });

  describe('onLiveTasks', () => {
    it('a live subagent not seen starting is listed; shell and ambient tasks are not', () => {
      agents.onLiveTasks([
        liveAgent({ subagent_type: SUBAGENT_TYPE, run_id: RUN_1 }),
        liveAgent({ task_id: OTHER_TASK, ambient: true }),
        { task_id: 'bash', task_type: 'local_bash' },
      ]);

      expect([...mocks.state.agents.keys()]).toEqual([TASK]);
      expect(agent()).toEqual({
        description: DESCRIPTION,
        type: SUBAGENT_TYPE,
        toolUseId: null,
        since: NOW,
        ended: false,
        runId: RUN_1,
        live: true,
      });
      expect(mocks.activity.scheduleProgress).toHaveBeenCalled();
    });

    it('a live subagent with no description or type: the defaults', () => {
      agents.onLiveTasks([liveAgent({ description: '' })]);

      expect(agent()).toMatchObject({
        description: i18n.t('worker.noDescription'),
        type: 'agent',
        runId: null,
      });
    });

    it('an ended subagent live under a newer run (or with no run ids) runs again', () => {
      start();
      agents.onTaskEvent(notification());

      agents.onLiveTasks([liveAgent({ run_id: RUN_2 })]);
      expect(agent()).toMatchObject({ ended: false, runId: RUN_2, live: true });

      agents.onTaskEvent(notification());
      agents.onLiveTasks([liveAgent()]);
      expect(agent()).toMatchObject({ ended: false, runId: RUN_2 });
    });

    it('an ended subagent still listed under its own run stays ended', () => {
      start({ run_id: RUN_2 });
      agents.onTaskEvent(notification());

      agents.onLiveTasks([liveAgent({ run_id: RUN_1 })]);

      expect(agent()).toMatchObject({ ended: 'completed', live: true });
    });

    it('a live subagent that leaves the list has completed; the one in the chat ends its view', async () => {
      start();
      start({ task_id: OTHER_TASK, description: OTHER_DESCRIPTION });
      agents.onLiveTasks([liveAgent(), liveAgent({ task_id: OTHER_TASK })]);
      agents.onTaskEvent(notification({ task_id: OTHER_TASK, status: 'failed' }));
      view();

      agents.onLiveTasks([]);

      expect(agent()).toMatchObject({ ended: 'completed', live: false, endedAt: NOW });
      expect(agent(OTHER_TASK)).toMatchObject({ ended: 'failed', live: false });
      await viewEnded();
      expect(said()[0]).toMatch(new RegExp(`^✅ 🤖 ${DESCRIPTION} `));
    });
  });

  describe('onAgentToolResult', () => {
    it('ends the foreground subagent of that tool call (and its view)', async () => {
      start();
      start({ task_id: OTHER_TASK, tool_use_id: 'toolu-other' });
      view();

      agents.onAgentToolResult(TOOL_USE);

      expect(agent()?.ended).toBe('completed');
      expect(agent(OTHER_TASK)?.ended).toBe(false);
      await viewEnded();
      expect(mocks.state.viewing).toBeNull();
    });

    it('an ended subagent is not ended again', () => {
      start();
      agents.onTaskEvent(notification({ status: 'stopped' }));

      agents.onAgentToolResult(TOOL_USE);

      expect(agent()?.ended).toBe('stopped');
    });
  });

  describe('/agents', () => {
    it('no subagents: the main agent, checked', async () => {
      await agents.report();

      expect(mocks.chat.sayHtml).toHaveBeenCalledWith(
        [
          i18n.t('worker.agentsHeader', { shown: i18n.t('worker.agentsMain') }),
          i18n.t('worker.noSubagents'),
        ].join('\n'),
        {
          inline_keyboard: [
            [{ text: `✓ ${i18n.t('worker.mainAgentButton')}`, callback_data: 'agents:0' }],
          ],
        }
      );
    });

    it('a button per running subagent (a long name clipped); the one in the chat checked', () => {
      const long = 'x'.repeat(BUTTON_TEXT_MAX);
      start();
      start({ task_id: OTHER_TASK, description: long });
      start({ task_id: 'ended' });
      agents.onTaskEvent(notification({ task_id: 'ended' }));
      view();

      const keyboard = agents.keyboard();

      expect(keyboard.inline_keyboard).toEqual([
        [{ text: i18n.t('worker.mainAgentButton'), callback_data: 'agents:0' }],
        [
          {
            text: `✓ 🤖 ${DESCRIPTION} · ${elapsedText(NOW)}`,
            callback_data: 'agents:1',
          },
        ],
        [{ text: expect.stringMatching(/^🤖 x+…$/), callback_data: 'agents:2' }],
      ]);
      expect(keyboard.inline_keyboard[2][0].text).toHaveLength(BUTTON_TEXT_MAX);
      expect(agents.html()).toBe(
        [
          i18n.t('worker.agentsHeader', { shown: '🤖 Review &lt;the&gt; diff' }),
          i18n.t('worker.agentsHolding'),
        ].join('\n')
      );
    });
  });

  describe('onButton', () => {
    it('the main agent while a subagent is shown: back to it, the list redrawn', async () => {
      start();
      view();
      agents.keyboard();

      await agents.onButton(MESSAGE_ID, 0);

      expect(said()).toEqual([i18n.t('worker.mainAgent')]);
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        MESSAGE_ID,
        agents.html(),
        agents.keyboard(),
        { redraw: true }
      );
    });

    it('the main agent while it is shown: only the list redrawn', async () => {
      await agents.onButton(MESSAGE_ID, 0);

      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(mocks.chat.editHtml).toHaveBeenCalled();
    });

    it('a subagent that ended since the list, or a stale button: it has finished', async () => {
      start();
      agents.keyboard();
      agents.onTaskEvent(notification());

      await agents.onButton(MESSAGE_ID, 1);
      await agents.onButton(MESSAGE_ID, 2);

      expect(said()).toEqual([i18n.t('worker.subagentEnded'), i18n.t('worker.subagentEnded')]);
    });

    it('a running subagent: shown, its history read as Claude', async () => {
      mocks.state.patchMeta({ sessionId: SESSION_ID });
      history();
      start();
      agents.keyboard();

      await agents.onButton(MESSAGE_ID, 1);
      await agents.onButton(MESSAGE_ID, 1);

      expect(said()).toEqual([
        i18n.t('worker.viewingAgent', { name: DESCRIPTION, type: SUBAGENT_TYPE }),
      ]);
      expect(mocks.isolation.claudeSh).toHaveBeenCalledWith(
        'node',
        [HISTORY_CLI_PATH, SESSION_ID, TASK, AGENTS_REPO_DIR],
        { cwd: AGENTS_HOME }
      );
      expect(mocks.state.viewing?.taskId).toBe(TASK);
    });
  });

  describe('switchView', () => {
    it('a subagent: the switch at once; in the background its brief, then its messages in as few chat messages as fit', async () => {
      start();
      history(
        { type: 'user', content: BRIEF },
        assistant(text(FIRST_TEXT), toolUse(BASH_STEP)),
        assistant(toolUse(READ_STEP)),
        { type: 'user', content: 'tool result' },
        assistant(text(SECOND_TEXT))
      );

      await agents.switchView(TASK);
      await allSent();

      const bash = describeTool(BASH_STEP.name, BASH_STEP.input);
      const read = describeTool(READ_STEP.name, READ_STEP.input);
      expect(said()).toEqual([
        i18n.t('worker.viewingAgent', { name: DESCRIPTION, type: SUBAGENT_TYPE }),
        `${i18n.t('worker.agentBrief')}${BRIEF}`,
        `🤖 ${DESCRIPTION}:\n${FIRST_TEXT}\n\n🔧 ${bash}\n\n🔧 ${read}\n\n🤖 ${DESCRIPTION}:\n${SECOND_TEXT}`,
      ]);
      expect(mocks.chat.call).not.toHaveBeenCalled();
      expect(mocks.state.viewing).toMatchObject({ taskId: TASK, texts: [FIRST_TEXT, SECOND_TEXT] });
    });

    it(`a long history: only its last ${WORKER.AGENT_REPLAY_ENTRIES} messages, packed, after "… K earlier messages"`, async () => {
      start();
      history(
        { type: 'user', content: BRIEF },
        ...Array.from({ length: HISTORY_ENTRIES }, (_, i) => assistant(text(`entry ${i}`)))
      );

      await agents.switchView(TASK);
      await allSent();

      const earlier = HISTORY_ENTRIES - WORKER.AGENT_REPLAY_ENTRIES;
      expect(said()).toHaveLength(3);
      const replayed = String(said()[2]);
      expect(replayed.startsWith(i18n.plural('worker.agentEarlier', earlier))).toBe(true);
      expect(replayed).toContain(`entry ${HISTORY_ENTRIES - 1}`);
      expect(replayed).toContain(`entry ${earlier}`);
      expect(replayed).not.toContain(`entry ${earlier - 1}\n`);
    });

    it('a long brief in full, in parts; long messages split, none cut', async () => {
      start();
      const brief = 'b'.repeat(WORKER.AGENT_TEXT_MAX + 1);
      const long = 'l'.repeat(WORKER.AGENT_TEXT_MAX);
      history({ type: 'user', content: [text(brief)] }, assistant(text(long)));

      await agents.switchView(TASK);
      await allSent();

      const parts = said().slice(1).map(String);
      expect(parts.every((part) => part.length <= WORKER.AGENT_TEXT_MAX)).toBe(true);
      expect(parts.slice(0, 2).join('')).toBe(`${i18n.t('worker.agentBrief')}${brief}`);
      expect(parts.slice(2).join('')).toBe(`🤖 ${DESCRIPTION}:\n${long}`);
    });

    it(`the replay's messages ${WORKER.AGENT_REPLAY_SPACING_MS} ms apart`, async () => {
      start();
      const long = 'l'.repeat(WORKER.AGENT_TEXT_MAX);
      history({ type: 'user', content: BRIEF }, assistant(text(long)));

      await agents.switchView(TASK);
      await vi.advanceTimersByTimeAsync(0);
      // The switch line and the brief at once, the next one only after the spacing
      expect(mocks.chat.say).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(WORKER.AGENT_REPLAY_SPACING_MS - 1);
      expect(mocks.chat.say).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.chat.say).toHaveBeenCalledTimes(3);
      await allSent();
      expect(mocks.chat.say).toHaveBeenCalledTimes(4);
    });

    it(`at most ${WORKER.AGENT_REPLAY_MESSAGES_MAX} replay messages: a brief needing more goes as a file, fewer of the messages when they do not fit`, async () => {
      start();
      const brief = 'b'.repeat(WORKER.AGENT_TEXT_MAX * WORKER.AGENT_REPLAY_MESSAGES_MAX);
      const entry = (i: number) => assistant(text(`${i}`.padEnd(WORKER.AGENT_TEXT_MAX, '.')));
      history(
        { type: 'user', content: brief },
        ...Array.from({ length: WORKER.AGENT_REPLAY_ENTRIES }, (_, i) => entry(i))
      );

      await agents.switchView(TASK);
      await allSent();

      expect(mocks.chat.sendTextDocument).toHaveBeenCalledExactlyOnceWith(
        WORKER.AGENT_BRIEF_FILE,
        brief,
        i18n.t('worker.agentBrief').trim()
      );
      // The switch line, then the replay's messages after the file: within the cap with it
      const replayed = said().slice(1).map(String);
      expect(replayed.length).toBeLessThanOrEqual(WORKER.AGENT_REPLAY_MESSAGES_MAX - 1);
      expect(replayed[0].startsWith('…')).toBe(true);
      // The newest message is in, the oldest dropped
      expect(replayed.join('')).toContain(`:\n${WORKER.AGENT_REPLAY_ENTRIES - 1}.`);
      expect(replayed.join('')).not.toContain(':\n0.');
    });

    it("the message loop never waits for the view's output (Telegram holding every send)", async () => {
      start();
      history({ type: 'user', content: BRIEF });
      agents.keyboard();
      // Telegram's flood control: no send returns
      mocks.chat.say.mockReturnValue(new Promise(() => undefined));
      mocks.chat.sayHtml.mockReturnValue(new Promise(() => undefined));

      await agents.onButton(MESSAGE_ID, 1);
      expect(mocks.state.viewing?.taskId).toBe(TASK);
      await agents.report();
      await agents.onButton(MESSAGE_ID, 0);

      expect(mocks.state.viewing).toBeNull();
      // The list redraws were tried (skipped under flood control: a redraw)
      expect(mocks.chat.editHtml).toHaveBeenCalledTimes(2);
    });

    it('an unknown subagent with no history read: its id, nothing else', async () => {
      mocks.bestEffort.run.mockImplementation(async (call, action) =>
        call.reason === 'subagent history' ? undefined : action()
      );

      await agents.switchView(TASK);
      await allSent();

      expect(said()).toEqual([i18n.t('worker.viewingAgent', { name: TASK, type: 'agent' })]);
    });

    it('an empty history output: nothing but the switch line', async () => {
      mocks.isolation.claudeSh.mockResolvedValue('');

      await agents.switchView(TASK);
      await allSent();

      expect(mocks.chat.say).toHaveBeenCalledTimes(1);
    });

    it('back to the main agent: the answers held meanwhile follow, kept for Telegram if it is unavailable', async () => {
      view();
      mocks.state.heldAnswers.push(HELD_ANSWER, SECOND_TEXT);

      await agents.switchView(null);
      await allSent();

      expect(said()).toEqual([
        i18n.t('worker.mainAgentHeld', { count: 2 }),
        HELD_ANSWER,
        SECOND_TEXT,
      ]);
      expect(mocks.answers.deliver).toHaveBeenCalledTimes(2);
      expect(mocks.state.heldAnswers).toEqual([]);
    });
  });

  describe('onSubagentMessage', () => {
    /** The coalesced send is due: it goes, and everything queued before it. */
    const flushed = async (): Promise<void> => {
      await vi.runOnlyPendingTimersAsync();
      await agents.settled();
    };

    it('ignored with no subagent in the chat or for another one', async () => {
      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
      view(OTHER_TASK);
      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
      await flushed();

      expect(mocks.chat.say).not.toHaveBeenCalled();
    });

    it('texts streamed together go as one message', async () => {
      start();
      view();

      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
      agents.onSubagentMessage(streamed(TASK, text(SECOND_TEXT)));
      await flushed();

      expect(said()).toEqual([`🤖 ${DESCRIPTION}:\n${FIRST_TEXT}\n\n${SECOND_TEXT}`]);
    });

    it(`at most one message per ${WORKER.AGENT_MIRROR_INTERVAL_MS} ms: the next ones wait and go together`, async () => {
      start();
      view();
      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
      await flushed();

      agents.onSubagentMessage(streamed(TASK, text(SECOND_TEXT)));
      agents.onSubagentMessage(streamed(TASK, text(HELD_ANSWER)));
      await vi.advanceTimersByTimeAsync(WORKER.AGENT_MIRROR_INTERVAL_MS - 1);
      expect(mocks.chat.say).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await allSent();

      expect(said()[1]).toBe(`🤖 ${DESCRIPTION}:\n${SECOND_TEXT}\n\n${HELD_ANSWER}`);
    });

    it('more than fits in one message: the newest (clipped when it alone is too long), the earlier counted', async () => {
      start();
      view();
      const long = 't'.repeat(WORKER.AGENT_TEXT_MAX + 1);

      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT), text(long)));
      await flushed();

      expect(said()).toEqual([
        `${i18n.plural('worker.agentEarlier', 1)}\n🤖 ${DESCRIPTION}:\n${'t'.repeat(WORKER.AGENT_TEXT_MAX - 1)}…`,
      ]);
    });

    it(`more than ${WORKER.AGENT_STEPS_SHOWN} steps: the last ones and the count, one message edited in place`, async () => {
      view();
      const steps = Array.from({ length: WORKER.AGENT_STEPS_SHOWN + 1 }, () => toolUse(BASH_STEP));

      agents.onSubagentMessage({ agent_id: TASK });
      agents.onSubagentMessage(streamed(TASK, ...steps));
      await flushed();
      agents.onSubagentMessage(streamed(TASK, toolUse(READ_STEP)));
      await flushed();

      const bash = describeTool(BASH_STEP.name, BASH_STEP.input);
      const read = describeTool(READ_STEP.name, READ_STEP.input);
      expect(mocks.chat.call).toHaveBeenCalledExactlyOnceWith('sendMessage', {
        text: `🔧 ${i18n.t('worker.subagent')}\n${Array(WORKER.AGENT_STEPS_SHOWN).fill(bash).join('\n')}${i18n.t('worker.agentSteps', { count: steps.length })}`,
      });
      expect(mocks.chat.edit).toHaveBeenCalledWith(
        FIRST_CALL_MESSAGE_ID,
        expect.stringContaining(read),
        { redraw: true }
      );
    });

    it('the owner switched away before it was sent: not shown', async () => {
      view();

      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT), toolUse(BASH_STEP)));
      mocks.state.viewing = null;
      await flushed();
      agents.onSubagentMessage(streamed(TASK, toolUse(BASH_STEP)));
      await flushed();

      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(mocks.chat.call).not.toHaveBeenCalled();
    });
  });

  describe('the answer after a subagent view', () => {
    const endInView = async (): Promise<void> => {
      start();
      const shown = view();
      agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
      await shown.sending;
      agents.onTaskEvent(notification());
      await viewEnded();
    };

    it("drops what repeats the subagent's messages the owner has just read", async () => {
      await endInView();

      expect(agents.notAgainAfterView(`${FIRST_TEXT}\n\n${HELD_ANSWER}`)).toBe(HELD_ANSWER);
    });

    it('held answers that only repeat it are not sent', async () => {
      mocks.state.heldAnswers.push(FIRST_TEXT, HELD_ANSWER);

      await endInView();

      expect(said().slice(-2)).toEqual([i18n.t('worker.mainAgentHeld', { count: 1 }), HELD_ANSWER]);
    });

    it(`unchanged when nothing was seen, or after ${WORKER.FINISHED_IN_VIEW_MS} ms`, async () => {
      expect(agents.notAgainAfterView(FIRST_TEXT)).toBe(FIRST_TEXT);

      await endInView();
      vi.advanceTimersByTime(WORKER.FINISHED_IN_VIEW_MS + 1);

      expect(agents.notAgainAfterView(FIRST_TEXT)).toBe(FIRST_TEXT);
      expect(agents.notAgainAfterView('')).toBe('');
    });

    it('a send that fails while the view replays is best effort: the view chain never rejects (no unhandled rejection), its next messages and its end still go', async () => {
      const bestEffort = new BestEffort(mock<FailureReporter>());
      mocks.bestEffort.run.mockImplementation((call, action) => bestEffort.run(call, action));
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        mocks.state.agents.set(TASK, {
          description: DESCRIPTION,
          type: SUBAGENT_TYPE,
          toolUseId: TOOL_USE,
          since: 0,
          ended: false,
        });
        history({ type: 'user', content: BRIEF });
        // Telegram's flood control refuses the brief (the 429s of 2026-12-06), then answers again
        mocks.chat.say
          .mockResolvedValueOnce(mock<TelegramMessage>())
          .mockRejectedValueOnce(new Error('Telegram sendMessage: 429 Too Many Requests'));

        await agents.switchView(TASK);
        const shown = mocks.state.viewing as AgentView;
        agents.onSubagentMessage(streamed(TASK, text(FIRST_TEXT)));
        await shown.sending;
        agents.onAgentToolResult(TOOL_USE);
        await viewEnded();
        // One real macrotask turn (no time passes): Node reports an unhandled rejection after the microtasks ran
        vi.useRealTimers();
        await new Promise((resolve) => setImmediate(resolve));

        expect(unhandled).not.toHaveBeenCalled();
        expect(said().slice(2)).toEqual([
          `🤖 ${DESCRIPTION}:\n${FIRST_TEXT}`,
          `✅ 🤖 ${DESCRIPTION} ${i18n.t('worker.agentCompleted')}`,
          i18n.t('worker.mainAgent'),
        ]);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('an agent gone from the list: named generically', async () => {
      start();
      view();
      agents.onAgentToolResult(TOOL_USE);
      mocks.state.agents.delete(TASK);

      await viewEnded();

      expect(said()[0]).toBe(
        `✅ 🤖 ${i18n.t('worker.subagent')} ${i18n.t('worker.agentCompleted')}`
      );
    });
  });

  describe('forShownAgent', () => {
    it('no subagent in the chat: the message as it is', () => {
      expect(agents.forShownAgent(HELD_ANSWER)).toBe(HELD_ANSWER);
    });

    it('a subagent in the chat: Claude is asked to relay it there', () => {
      start();
      view();

      const message = agents.forShownAgent(HELD_ANSWER);

      expect(message).toContain(`"${DESCRIPTION}" (agent id ${TASK})`);
      expect(message).toContain(`SendMessage (to: "${TASK}")`);
      expect(message.endsWith(`\n\n${HELD_ANSWER}`)).toBe(true);
    });
  });
});
