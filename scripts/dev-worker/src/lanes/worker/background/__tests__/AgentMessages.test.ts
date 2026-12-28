import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER } from '../../../../constants/worker';
import { STEPS_PAGE, TURN_STEPS } from '../../../../constants/turnSteps';
import { HttpError } from '../../../../errors/HttpError';
import { TelegramApiError } from '../../../../errors/TelegramApiError';
import { Translator } from '../../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { RichBlock, RichDetails } from '../../../../types/richMessage';
import type { TelegramMessage } from '../../../../types/telegram';
import { REDACTED } from '../../../../utils/workflows/ScrubSecrets';
import { AgentsView } from '../AgentsView';
import {
  FIRST_CALL_MESSAGE_ID,
  bindAgentsView,
  type AgentsViewMocks,
} from './__mocks__/AgentsView.mock';

const HISTORY_CLI_PATH = '/dist/cli/subagent-history.js';
vi.mock('../../../../utils/PackageFile', () => ({ packageFile: () => HISTORY_CLI_PATH }));

const NOW = Date.parse('2026-12-28T12:00:00Z');
const TASK = 'task-a';
const OTHER_TASK = 'task-b';
const TOOL_USE = 'toolu-agent';
const NAME = 'Review the diff';
const OTHER_NAME = 'Explore the docs';
const OWN_SECRET = 'the-worker-own-secret-value';
/** Put together so that no scanner takes this file for a leak. */
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const BASH_DEFAULT_MS = 300_000;
const STEP_MS = 1_500;
const INTERVAL_MS = WORKER.AGENT_MIRROR_INTERVAL_MS;
const FIRST = FIRST_CALL_MESSAGE_ID;
const SECOND = FIRST + 1;
/** An output as long as one is kept: with this many running steps a message is full. */
const LONG_OUTPUT = 'o'.repeat(TURN_STEPS.OUTPUT_HEAD_CHARS + TURN_STEPS.OUTPUT_TAIL_CHARS);
const RUNNING_PER_MESSAGE = Math.floor(STEPS_PAGE.MAX_CHARS / (STEPS_PAGE.RESULT_ROOM_CHARS + 100));

const refusal = (description: string): TelegramApiError =>
  new TelegramApiError(
    `Telegram: 400 ${description}`,
    'sendRichMessage',
    1,
    new HttpError(description, 400, '', 1)
  );
const REFUSED = refusal('Bad Request: RICH_MESSAGE_INVALID');
const GONE = refusal('Bad Request: message to edit not found');
const UNAVAILABLE = new TelegramApiError('Telegram: HTTP 502', 'sendRichMessage', 3);

const text = (value: string) => ({ type: 'text', text: value });
const bash = (id: string, command = `echo ${id}`) => ({
  type: 'tool_use',
  id,
  name: 'Bash',
  input: { command },
});
const result = (id: string, content: unknown = `out ${id}`, isError = false) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
  is_error: isError,
});
/** A history entry `seconds` after NOW (the subagent-history CLI's output). */
const past = (type: 'assistant' | 'user', seconds: number, ...content: unknown[]) => ({
  type,
  id: `msg-${seconds}`,
  at: new Date(NOW + seconds * 1000).toISOString(),
  content,
});

describe('AgentMessages', () => {
  let mocks: AgentsViewMocks;
  let i18n: Translator;
  let agents: AgentsView;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const container = createTestContainer();
    mocks = bindAgentsView(container, {
      TELEGRAM_BOT_TOKEN: OWN_SECRET,
      [TURN_STEPS.BASH_TIMEOUT_VARIABLE]: String(BASH_DEFAULT_MS),
    });
    // Best effort as it is: a failure is swallowed
    mocks.bestEffort.run.mockImplementation(async (_call, action) => {
      try {
        return await action();
      } catch {
        return undefined;
      }
    });
    mocks.isolation.claudeSh.mockResolvedValue('[]');
    i18n = container.get(Translator);
    agents = container.get(AgentsView);
    for (const [task_id, description] of [
      [TASK, NAME],
      [OTHER_TASK, OTHER_NAME],
    ])
      agents.onTaskEvent({
        type: 'system',
        subtype: 'task_started',
        task_type: 'local_agent',
        task_id,
        description,
        tool_use_id: `${TOOL_USE}-${task_id}`,
      });
  });

  afterEach(() => useRealTimers());

  const history = (...messages: unknown[]): void => {
    mocks.isolation.claudeSh.mockResolvedValue(JSON.stringify(messages));
  };
  /** The subagent opened, its replay through. */
  const open = async (taskId = TASK): Promise<void> => {
    await agents.switchView(taskId);
    await vi.runAllTimersAsync();
    await agents.settled();
  };
  const says = (...content: unknown[]): void =>
    agents.onSubagentMessage({ type: 'assistant', agent_id: TASK, message: { content } });
  const gets = (...content: unknown[]): void =>
    agents.onSubagentMessage({ type: 'user', agent_id: TASK, message: { content } });
  /** One coalescing interval passes, with what it sends. */
  const interval = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
  };
  const isStep = (block: RichBlock): block is RichDetails => block.type === 'details';
  /** The steps' summaries of blocks. */
  const titles = (blocks: RichBlock[]): string[] =>
    blocks.filter(isStep).map(({ summary }) => String(summary));
  const sent = (): RichBlock[][] => mocks.chat.sayRich.mock.calls.map(([blocks]) => blocks);
  const edits = (): [number, RichBlock[]][] =>
    mocks.chat.editRich.mock.calls.map(([id, blocks]) => [id, blocks]);
  const lastEdit = (id: number): RichBlock[] =>
    edits()
      .filter(([messageId]) => messageId === id)
      .at(-1)?.[1] ?? [];
  const said = (): string[] => mocks.chat.say.mock.calls.map(([line]) => line);
  const heldBack = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  };

  describe('live', () => {
    it('a step appears as it starts; its result, status and time are edited in; no buttons', async () => {
      await open();
      says(bash('a', 'npm test'));
      await interval();

      expect(sent()).toEqual([
        [
          { type: 'paragraph', text: `🔧 ${NAME}` },
          {
            type: 'details',
            summary: '1. Bash: npm test · ⏳',
            blocks: [
              { type: 'pre', text: 'npm test', language: 'bash' },
              { type: 'paragraph', text: 'timeout 5m (default)' },
              { type: 'paragraph', text: i18n.t('steps.running') },
            ],
          },
        ],
      ]);

      gets(result('a', 'PASS'));
      await interval();

      expect(mocks.chat.editRich).toHaveBeenCalledExactlyOnceWith(
        FIRST,
        [
          { type: 'paragraph', text: `🔧 ${NAME}` },
          expect.objectContaining({
            summary: `1. Bash: npm test · ✅ · ${INTERVAL_MS / 1000}s`,
            blocks: expect.arrayContaining([{ type: 'pre', text: 'PASS' }]),
          }),
        ],
        undefined,
        expect.objectContaining({ redraw: true })
      );
      await interval();
      expect(edits()).toHaveLength(1);
    });

    it('no step is left out: the next ones join the message; a failed one is marked', async () => {
      await open();
      for (let i = 1; i <= 12; i++) {
        says(bash(`s${i}`));
        gets(result(`s${i}`, 'x', i === 12));
        await interval();
      }

      expect(sent()).toHaveLength(1);
      expect(titles(lastEdit(FIRST))).toHaveLength(12);
      expect(titles(lastEdit(FIRST)).at(-1)).toBe('12. Bash: echo s12 · ❌ · 0s');
    });

    it('secrets are masked in the command and in the output', async () => {
      await open();
      says(bash('a', `echo ${TOKEN} ${OWN_SECRET}`));
      gets(result('a', `${OWN_SECRET}\n${TOKEN}`));
      await interval();

      const shown = JSON.stringify(sent());
      expect(shown).toContain(REDACTED);
      expect(shown).not.toContain(TOKEN);
      expect(shown).not.toContain(OWN_SECRET);
    });

    it('after a text the steps start a new message; a result still lands in the earlier one', async () => {
      await open();
      says(bash('a'));
      await interval();
      says(text('Checking.'), bash('b'));
      await interval();
      gets(result('a', 'late'));
      await interval();

      expect(said().at(-1)).toBe(`🤖 ${NAME}:\nChecking.`);
      expect(sent().map(titles)).toEqual([['1. Bash: echo a · ⏳'], ['2. Bash: echo b · ⏳']]);
      expect(edits()).toHaveLength(1);
      expect(JSON.stringify(lastEdit(FIRST))).toContain('late');
    });

    it('a step that does not fit starts a new message, with room kept for the results still to come', async () => {
      await open();
      const ids = Array.from({ length: RUNNING_PER_MESSAGE + 1 }, (_, i) => `p${i}`);
      says(...ids.map((id) => bash(id)));
      await interval();
      await interval();
      expect(sent().map((blocks) => titles(blocks).length)).toEqual([RUNNING_PER_MESSAGE, 1]);

      gets(...ids.map((id) => result(id, LONG_OUTPUT)));
      await interval();
      await interval();

      expect(titles(lastEdit(FIRST)).every((title) => title.includes('✅'))).toBe(true);
      expect(titles(lastEdit(SECOND))).toEqual([
        expect.stringContaining(`${ids.length}. Bash: echo ${ids.at(-1)} · ✅`),
      ]);
    });

    it('at most one text and one call for the steps per interval; texts and steps keep their order', async () => {
      await open();
      const before = said().length;
      says(bash('a'));
      await interval();
      says(bash('b'));
      says(text('One.'));
      says(bash('c'));
      gets(result('a'));
      await vi.advanceTimersByTimeAsync(0);
      // The edit waits longest; the text need not wait for it; the new message goes next
      expect([edits().length, said().length - before, sent().length]).toEqual([1, 1, 1]);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
      expect(sent()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect([edits().length, said().length - before, sent().length]).toEqual([1, 1, 2]);
      expect(titles(lastEdit(FIRST))).toHaveLength(2);
      expect(titles(sent()[1])).toEqual(['3. Bash: echo c · ⏳']);
    });

    it('what the subagent is told, a result of an unknown call and another subagent’s: nothing', async () => {
      await open();
      const before = said().length;
      gets(text('Check the tests too'), result('unknown'));
      agents.onSubagentMessage({
        type: 'assistant',
        agent_id: 'nested',
        message: { content: [bash('n')] },
      });
      await interval();

      expect(said()).toHaveLength(before);
      expect(sent()).toEqual([]);
      expect(edits()).toEqual([]);
    });

    it(`more than ${WORKER.AGENT_OPEN_MESSAGES_MAX} messages wait for a result: the oldest waits no more`, async () => {
      await open();
      for (let i = 0; i <= WORKER.AGENT_OPEN_MESSAGES_MAX; i++) {
        says(text(`t${i}`), bash(`m${i}`));
        await interval();
      }
      await interval();

      expect(edits().map(([id]) => id)).toEqual([FIRST]);
      expect(titles(lastEdit(FIRST))).toEqual(['1. Bash: echo m0 · ⏹']);
      gets(result('m0'), result('m1'));
      await interval();
      expect(edits().map(([id]) => id)).toEqual([FIRST, SECOND]);
    });
  });

  describe('Telegram asks to wait, fails or refuses', () => {
    it('a redraw skipped under flood control comes again at the interval, with the newest state', async () => {
      await open();
      says(bash('a'));
      await interval();
      mocks.chat.editRich.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      gets(result('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(edits()).toHaveLength(1);
      says(bash('b'));
      await interval();
      expect(edits()).toHaveLength(2);
      await interval();
      await interval();
      await interval();

      expect(edits()).toHaveLength(3);
      expect(titles(lastEdit(FIRST))).toEqual([
        expect.stringContaining('✅'),
        '2. Bash: echo b · ⏳',
      ]);
    });

    it('a failed edit is tried again; a failed send only with the next change, and no step is lost', async () => {
      await open();
      mocks.chat.sayRich.mockRejectedValueOnce(UNAVAILABLE);
      says(bash('a'));
      await interval();
      await interval();
      await interval();
      expect(sent()).toHaveLength(1);

      says(bash('b'));
      await interval();
      expect(titles(sent()[1])).toHaveLength(2);

      mocks.chat.editRich.mockRejectedValueOnce(UNAVAILABLE);
      gets(result('a'));
      await interval();
      await interval();
      await interval();
      expect(edits()).toHaveLength(2);
    });

    it('a refused rich message: this view goes on with one plain line per step, said once in the log', async () => {
      await open();
      mocks.chat.sayRich.mockRejectedValue(REFUSED);
      says(bash('a'), bash('b'));
      await interval();
      gets(result('a'));
      says(bash('c'));
      await interval();
      says(text('Now the rest.'), bash('d'));
      await interval();
      await interval();

      expect(sent()).toHaveLength(1);
      expect(mocks.chat.call.mock.calls).toEqual([
        ['sendMessage', { text: `🔧 ${NAME}\nBash: echo a\nBash: echo b` }],
        ['sendMessage', { text: `🔧 ${NAME}\nBash: echo d` }],
      ]);
      expect(mocks.chat.edit).toHaveBeenCalledExactlyOnceWith(
        FIRST,
        `🔧 ${NAME}\nBash: echo a\nBash: echo b\nBash: echo c`,
        expect.objectContaining({ redraw: true })
      );
      expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
    });

    it('plain lines in as many messages as they need, none left out', async () => {
      await open();
      mocks.chat.sayRich.mockRejectedValue(REFUSED);
      says(bash('first'));
      await interval();
      const commands = Array.from({ length: 60 }, (_, i) => `${i} ${'c'.repeat(100)}`);
      for (const [i, command] of commands.entries()) says(bash(`l${i}`, command));
      await interval();
      await interval();
      await interval();

      const texts = [
        ...mocks.chat.call.mock.calls.map(([, body]) => String(body?.text)),
        ...mocks.chat.edit.mock.calls.map(([, line]) => line),
      ];
      expect(texts.every((line) => line.length <= WORKER.AGENT_TEXT_MAX)).toBe(true);
      for (const command of commands) expect(texts.join('\n')).toContain(command);
    });

    it('an edit refused after the message was sent: its steps as plain lines in its place', async () => {
      await open();
      says(bash('a'));
      await interval();
      mocks.chat.editRich.mockRejectedValue(REFUSED);
      gets(result('a'));
      await interval();
      await interval();

      expect(edits()).toHaveLength(1);
      expect(mocks.chat.edit).toHaveBeenCalledExactlyOnceWith(
        FIRST,
        `🔧 ${NAME}\nBash: echo a`,
        expect.anything()
      );
    });

    it('refused in every form: given up, the next step in a new message', async () => {
      await open();
      mocks.chat.sayRich.mockRejectedValue(REFUSED);
      mocks.chat.call.mockRejectedValueOnce(REFUSED);
      says(bash('a'));
      await interval();
      await interval();
      expect(mocks.chat.call).toHaveBeenCalledTimes(1);
      says(bash('b'));
      await interval();

      expect(mocks.chat.call).toHaveBeenLastCalledWith('sendMessage', {
        text: `🔧 ${NAME}\nBash: echo b`,
      });
    });

    it('the owner deleted the message: no more edits of it, the next step in a new one', async () => {
      await open();
      says(bash('a'), bash('b'));
      await interval();
      mocks.chat.editRich.mockRejectedValueOnce(GONE);
      gets(result('a'));
      await interval();
      gets(result('b'));
      says(bash('c'));
      await interval();
      await interval();

      expect(edits()).toHaveLength(1);
      expect(sent().map(titles)).toEqual([
        ['1. Bash: echo a · ⏳', '2. Bash: echo b · ⏳'],
        ['3. Bash: echo c · ⏳'],
      ]);
    });
  });

  describe('the replay', () => {
    it('the steps with their results; the time only where the history has it; secrets masked', async () => {
      const untimed = { ...past('assistant', 5, bash('b')), at: undefined };
      history(
        past('user', 0, text('Review it')),
        past('assistant', 1, bash('a', `echo ${TOKEN}`)),
        past('user', 3, result('a', `${TOKEN} done`)),
        untimed,
        past('user', 6, result('b', 'no', true))
      );
      await open();

      const [blocks] = sent();
      expect(titles(blocks)).toEqual([
        `1. Bash: echo ${REDACTED} · ✅ · 2s`,
        '2. Bash: echo b · ❌',
      ]);
      expect(JSON.stringify(blocks)).toContain('done');
      expect(JSON.stringify(blocks)).not.toContain(TOKEN);
      expect(edits()).toEqual([]);
    });

    it('a step still running gets its result live; the next step joins the message, numbered on', async () => {
      history(past('assistant', -10, bash('a')));
      await open();
      vi.setSystemTime(NOW);
      expect(titles(sent()[0])).toEqual(['1. Bash: echo a · ⏳']);

      gets(result('a'));
      says(bash('b'));
      await interval();

      expect(sent()).toHaveLength(1);
      expect(titles(lastEdit(FIRST))).toEqual([
        '1. Bash: echo a · ✅ · 10s',
        '2. Bash: echo b · ⏳',
      ]);
    });

    it('the earlier messages are counted above the first steps; the numbers count them', async () => {
      const steps = Array.from({ length: WORKER.AGENT_REPLAY_ENTRIES + 3 }, (_, i) =>
        past('assistant', i, bash(`h${i}`))
      );
      history(...steps);
      await open();

      const [blocks] = sent();
      expect(blocks.slice(0, 2)).toEqual([
        { type: 'paragraph', text: i18n.plural('worker.agentEarlier', 3) },
        { type: 'paragraph', text: `🔧 ${NAME}` },
      ]);
      expect(sent().flatMap(titles)[0]).toBe('4. Bash: echo h3 · ⏳');
      expect(sent().flatMap(titles)).toHaveLength(WORKER.AGENT_REPLAY_ENTRIES);
      // Only above the first of the messages (steps still running keep room for their results: more than one message)
      expect(sent()[1][0]).toEqual({ type: 'paragraph', text: `🔧 ${NAME}` });
    });

    it('streamed while the history was read: shown once, also when the history has it; none lost', async () => {
      const read = heldBack<string>();
      mocks.isolation.claudeSh.mockReturnValue(read.promise);
      await agents.switchView(TASK);
      // In the history already, then streamed: a step with its result, a result of an older step, a text
      agents.onSubagentMessage({
        type: 'assistant',
        agent_id: TASK,
        message: { id: 'msg-2', content: [text('Found it.'), bash('b')] },
      });
      gets(result('a', 'streamed a'));
      gets(result('b', 'streamed b'));
      says(bash('c'));
      read.resolve(
        JSON.stringify([
          past('assistant', 1, bash('a')),
          past('assistant', 2, text('Found it.'), bash('b')),
        ])
      );
      await vi.runAllTimersAsync();
      await interval();

      expect(said().filter((line) => line.includes('Found it.'))).toHaveLength(1);
      expect(sent().map(titles)).toEqual([
        ['1. Bash: echo a · ⏳'],
        [expect.stringMatching(/^2\. Bash: echo b · ✅/), '3. Bash: echo c · ⏳'],
      ]);
      expect(JSON.stringify(lastEdit(FIRST))).toContain('streamed a');
    });

    it('streamed only after the replay, but read in the history: not shown again', async () => {
      history(past('assistant', 1, text('Same.'), bash('a')), past('user', 2, result('a')));
      await open();
      const before = said().length;
      agents.onSubagentMessage({
        type: 'assistant',
        agent_id: TASK,
        message: { id: 'msg-1', content: [text('Same.'), bash('a')] },
      });
      gets(result('a'));
      // The same words in another message are news
      says(text('Same.'));
      await interval();

      expect(said()).toHaveLength(before + 1);
      expect(sent()).toHaveLength(1);
      expect(edits()).toEqual([]);
    });

    it('a step that could not be sent goes with the next change', async () => {
      history(past('assistant', 1, bash('a')));
      mocks.chat.sayRich.mockRejectedValueOnce(UNAVAILABLE);
      await open();
      gets(result('a'));
      await interval();

      expect(titles(sent()[1])).toEqual([expect.stringContaining('1. Bash: echo a · ✅')]);
    });

    it('the owner leaves during it: the rest stays out, a running step sent says it has no result', async () => {
      history(
        past('assistant', 1, bash('a')),
        past('assistant', 2, text('One.')),
        past('assistant', 3, bash('b'))
      );
      await agents.switchView(TASK);
      await vi.advanceTimersByTimeAsync(0);
      says(text('Live.'));
      await agents.switchView(null);
      await vi.runAllTimersAsync();

      expect(sent()).toHaveLength(1);
      expect(titles(lastEdit(FIRST))).toEqual(['1. Bash: echo a · ⏹']);
      expect(said().slice(1)).toEqual([i18n.t('worker.mainAgent')]);
    });
  });

  describe('the end of the view', () => {
    const NO_RESULT = '1. Bash: echo a · ⏹';
    /** A running step in the chat. */
    const running = async (): Promise<void> => {
      await open();
      says(bash('a'));
      await interval();
    };

    it('the subagent finished: what is pending goes once, a step without a result says so, then its line', async () => {
      await running();
      agents.onAgentToolResult(`${TOOL_USE}-${TASK}`);
      says(text('The whole diff is fine now.'), bash('b'));
      gets(result('b'));
      await vi.runAllTimersAsync();

      expect(titles(lastEdit(FIRST))).toEqual([NO_RESULT]);
      expect(JSON.stringify(lastEdit(FIRST))).toContain(i18n.t('steps.agentNoResult'));
      expect(sent().map(titles)[1]).toEqual([expect.stringContaining('2. Bash: echo b · ✅')]);
      expect(said().slice(-3)).toEqual([
        `🤖 ${NAME}:\nThe whole diff is fine now.`,
        expect.stringMatching(/^✅ 🤖/),
        i18n.t('worker.mainAgent'),
      ]);
      // Its last words are not repeated by the main agent; steps are no words
      expect(agents.notAgainAfterView('The whole diff is fine now.\n\nReleased.')).toBe(
        'Released.'
      );

      const calls = mocks.chat.editRich.mock.calls.length;
      gets(result('a'));
      await vi.runAllTimersAsync();
      expect(mocks.chat.editRich).toHaveBeenCalledTimes(calls);
    });

    it.each([
      ['the main agent', null],
      ['another subagent', OTHER_TASK],
    ])('a switch to %s: the pending result goes first, nothing after it', async (_what, to) => {
      await running();
      gets(result('a'));
      await agents.switchView(to);
      await vi.runAllTimersAsync();

      expect(edits()).toHaveLength(1);
      expect(titles(lastEdit(FIRST))).toEqual([expect.stringContaining('✅')]);
      const [edit] = mocks.chat.editRich.mock.invocationCallOrder;
      expect(edit).toBeLessThan(mocks.chat.say.mock.invocationCallOrder.at(-1) as number);
    });

    it('an edit on its way: no longer wanted, the last state after it, and it is no redraw', async () => {
      await running();
      const answer = heldBack<boolean>();
      mocks.chat.editRich.mockReturnValueOnce(answer.promise);
      says(bash('b'));
      await interval();
      const [, , , options] = mocks.chat.editRich.mock.calls[0];
      expect(options?.stillWanted?.()).toBe(true);
      gets(result('a'));
      await agents.switchView(null);
      expect(options?.stillWanted?.()).toBe(false);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(edits()).toHaveLength(1);
      answer.resolve(false);
      await vi.runAllTimersAsync();

      expect(edits()).toHaveLength(2);
      expect(titles(lastEdit(FIRST))).toEqual([
        expect.stringContaining('✅'),
        '2. Bash: echo b · ⏹',
      ]);
      expect(mocks.chat.editRich.mock.calls[1][3]).toEqual({});
    });

    it('the session was lost, the subagents with it: the message keeps its name', async () => {
      await running();
      mocks.state.agents.clear();
      await agents.switchView(null);
      await vi.runAllTimersAsync();

      expect(lastEdit(FIRST)[0]).toEqual({ type: 'paragraph', text: `🔧 ${NAME}` });
      expect(titles(lastEdit(FIRST))).toEqual([NO_RESULT]);
    });

    it('the worker stops: the steps in the chat end too; with no subagent shown nothing happens', async () => {
      await agents.onStop();
      await running();
      await agents.onStop();

      expect(titles(lastEdit(FIRST))).toEqual([NO_RESULT]);
    });

    it('two signals of one end: one end line', async () => {
      await running();
      agents.onTaskEvent({ subtype: 'task_notification', task_id: TASK, status: 'completed' });
      agents.onLiveTasks([]);
      mocks.state.agents.get(TASK)!.ended = false;
      agents.onAgentToolResult(`${TOOL_USE}-${TASK}`);
      await vi.runAllTimersAsync();

      expect(said().filter((line) => line.startsWith('✅'))).toHaveLength(1);
      expect(edits()).toHaveLength(1);
    });

    it('the owner opens another subagent while the last state is on its way: that one stays', async () => {
      await running();
      agents.onAgentToolResult(`${TOOL_USE}-${TASK}`);
      const answer = heldBack<boolean>();
      mocks.chat.editRich.mockReturnValueOnce(answer.promise);
      await vi.advanceTimersByTimeAsync(WORKER.AGENT_VIEW_END_DELAY_MS);
      await agents.switchView(OTHER_TASK);
      answer.resolve(true);
      await vi.runAllTimersAsync();

      expect(mocks.state.viewing?.taskId).toBe(OTHER_TASK);
      expect(said()).not.toContain(i18n.t('worker.mainAgent'));
    });

    it('more than two calls are left: spaced as the replay is', async () => {
      await open();
      says(text('One.'), bash('a'));
      await interval();
      says(text('Two.'), bash('b'));
      await interval();
      mocks.chat.sayRich.mockResolvedValue({ message_id: 900 } as TelegramMessage);
      says(text('Three.'), bash('c'));
      const calls = (): number =>
        sent().length + edits().length + said().filter((line) => line.startsWith('🤖')).length;
      const before = calls();
      void agents.switchView(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls() - before).toBe(2);
      await vi.advanceTimersByTimeAsync(WORKER.AGENT_REPLAY_SPACING_MS);
      expect(calls() - before).toBe(3);
      await vi.runAllTimersAsync();
      expect(calls() - before).toBe(4);
    });
  });

  it('a step’s time is known from its start in the stream', async () => {
    await open();
    says(bash('a'));
    await vi.advanceTimersByTimeAsync(STEP_MS);
    gets(result('a'));
    await interval();
    expect(titles(lastEdit(FIRST))).toEqual(['1. Bash: echo a · ✅ · 1.5s']);
  });
});
