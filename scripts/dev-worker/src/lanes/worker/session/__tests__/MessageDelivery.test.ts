import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { chatLanguageNote } from '../../../../constants/i18n';
import { Translator } from '../../../../i18n/Translator';
import { VoiceTriggers } from '../../../../services/voice/VoiceTriggers';
import { voiceNote } from '../../../../services/VoiceService';
import { createTestContainer } from '../../../../test-utils';
import type { AgentState, AgentView } from '../WorkerState';
import { MessageDelivery, type QueuedMessage } from '../MessageDelivery';
import {
  bindTurnDeliveryMocks,
  SENT_MESSAGE_ID,
  TEST_TTS_KEY,
  type TurnDeliveryMocks,
} from '../../__tests__/__mocks__/TurnTracker.mock';

/** A background task's notification a refused turn of Claude's own was for. */
const NOTIFICATION = '[Background task "Tests" (bg-2) completed: exit code 0]';
const NOW = new Date('2026-12-06T12:00:00Z');
const MESSAGE_ID = 9;
const TEXT = 'deploy it';
const PROMPT = 'the prompt';
const LIMIT_TEXT = '⛔ plan limit until 15:00';
const LANE_NOTE = '[fast lane said]';
const ONCALL_NOTE = '[on-call report]';
const OWNER_NOTE = '[a note for Claude]';
const RETRY_ID = 'r1';
const STOP_REASON = 'the owner sent /stop';
const INSTRUCTIONS = 'keep the PR list';
const SUBAGENT = 'researcher';
const TASK_ID = 'task-1';
const MINUTES = 42;
const LAST_ANSWER = '2026-12-06T11:00:00Z';
const AGENT: AgentState = {
  description: SUBAGENT,
  type: 'general-purpose',
  toolUseId: null,
  since: 0,
  ended: false,
};
const VOICE_MESSAGE = { kind: 'voice', file_id: 'voice-1' };
const VIEW: AgentView = {
  taskId: TASK_ID,
  steps: [],
  stepsMessage: null,
  texts: [],
  sending: Promise.resolve(),
};

/** The owner's messages into the worker's session: a new turn, mid-turn, the notes, /stop, /compact, retry. */
describe('MessageDelivery', () => {
  let mocks: TurnDeliveryMocks;
  let delivery: MessageDelivery;
  let session: MockProxy<Query>;
  let i18n: Translator;
  let triggers: VoiceTriggers;

  function build(env: Record<string, string> = {}): void {
    const container = createTestContainer();
    mocks = bindTurnDeliveryMocks(container);
    Object.assign(mocks.env, env);
    session = mock<Query>();
    mocks.state.session = session;
    mocks.incoming.buildPrompt.mockResolvedValue(TEXT);
    delivery = container.get(MessageDelivery);
    i18n = container.get(Translator);
    triggers = container.get(VoiceTriggers);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    build();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The messages sent into Claude's input. */
  const sent = () => mocks.input['queue'];
  const lastUuid = () => String(sent().at(-1)?.uuid);
  const lastSent = () => String(sent().at(-1)?.message.content);
  const message = (extra: Partial<QueuedMessage> = {}): QueuedMessage => ({ text: TEXT, ...extra });

  describe('deliver', () => {
    it('idle: a new turn with the prompt, the chat language note and the notes before it', async () => {
      mocks.state.notesForClaude.push(OWNER_NOTE);
      mocks.activity.fastLaneNote.mockResolvedValue(LANE_NOTE);
      mocks.oncall.note.mockResolvedValue(ONCALL_NOTE);

      await delivery.deliver(message());

      expect(mocks.settings.syncBeforeTurn).toHaveBeenCalled();
      expect(lastSent()).toBe(
        `${ONCALL_NOTE}\n\n${LANE_NOTE}\n\n${OWNER_NOTE}\n\n${TEXT}\n\n${chatLanguageNote(i18n.current)}`
      );
      expect(sent().at(-1)).not.toHaveProperty('priority');
      expect(mocks.state.lastPrompt).toBe(lastSent());
      expect(mocks.state.turn).not.toBeNull();
      expect(mocks.state.notesForClaude).toEqual([]);
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', TEXT, { kind: 'text' });
    });

    it('the plan limit in force: said when it resets, nothing delivered', async () => {
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);
      await delivery.deliver(message());
      expect(mocks.chat.say).toHaveBeenCalledWith(
        i18n.t('worker.notDeliveredLimit', { limit: LIMIT_TEXT })
      );
      expect(sent()).toHaveLength(0);
    });

    it('the plan limit in force with the interrupted task waiting: queued, only the queue line (said by it)', async () => {
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.interrupted.queue.mockResolvedValue(true);
      await delivery.deliver(message());
      expect(mocks.interrupted.queue).toHaveBeenCalledWith(message());
      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(sent()).toHaveLength(0);
    });

    it('the scheduled task that continues the interrupted task: handled before anything else', async () => {
      mocks.interrupted.beforeDelivery.mockResolvedValue(true);
      await delivery.deliver(message());
      expect(mocks.incoming.buildPrompt).not.toHaveBeenCalled();
      expect(sent()).toHaveLength(0);
    });

    it('the first owner message of a turn makes it the owner’s; one that joins a turn too', async () => {
      await delivery.deliver(message());
      expect(mocks.state.turn?.owner).toBe(true);
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.deliver(message());
      expect(mocks.state.turn?.owner).toBe(true);
    });

    it('an empty message: said, nothing delivered', async () => {
      mocks.incoming.buildPrompt.mockResolvedValue('');
      await delivery.deliver(message());
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.emptyMessage'));
      expect(sent()).toHaveLength(0);
    });

    it("the prompt's status line is sent once and then edited", async () => {
      mocks.incoming.buildPrompt.mockImplementation(async (_message, setStatus) => {
        await setStatus?.('transcribing');
        await setStatus?.('transcribed');
        return TEXT;
      });
      await delivery.deliver(message());
      expect(mocks.chat.call).toHaveBeenCalledWith('sendMessage', { text: 'transcribing' });
      expect(mocks.chat.edit).toHaveBeenCalledWith(SENT_MESSAGE_ID, 'transcribed');
    });

    it('while a subagent is viewed: the message goes to it, said in the chat', async () => {
      mocks.state.viewing = VIEW;
      mocks.state.agents.set(TASK_ID, AGENT);
      mocks.agents.forShownAgent.mockImplementation((text) => `[to the subagent] ${text}`);
      await delivery.deliver(message());
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.forSubagent', { name: SUBAGENT }));
      expect(lastSent()).toContain(`[to the subagent] ${TEXT}`);
    });

    it('mid-turn: read at the next step; running commands moved to the background first', async () => {
      mocks.workerChat.call.mockResolvedValue({ message_id: SENT_MESSAGE_ID });
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      mocks.state.foregroundToolIds.add('tool-1');
      session.backgroundTasks.mockResolvedValue(true as never);

      await delivery.deliver(message());

      expect(sent().at(-1)).toMatchObject({ priority: 'next' });
      expect(lastSent()).toMatch(/moved to the background/);
      expect(mocks.state.deliveredMidTurn).toBe(true);
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.deliveredMovedToBackground'));
    });

    it('mid-turn with nothing in the foreground: delivered as is', async () => {
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.deliver(message());
      expect(session.backgroundTasks).not.toHaveBeenCalled();
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.delivered'));
    });

    it('during a quiet turn: the message joins it and the turn is shown', async () => {
      mocks.workerChat.call.mockResolvedValue({ message_id: SENT_MESSAGE_ID });
      mocks.state.turn = {
        progress: null,
        started: Date.now(),
        steps: 0,
        lastEdit: 0,
        quiet: true,
      };
      await delivery.deliver(message());
      expect(sent().at(-1)).toMatchObject({ priority: 'next' });
      expect(mocks.state.turn?.quiet).toBe(false);
      expect(mocks.state.lastPrompt).toBe(lastSent());
    });

    it('a voice message with a voice reply wanted: the voice note for Claude, the trigger kept with the message', async () => {
      build({ GOOGLE_TTS_API_KEY: TEST_TTS_KEY });
      mocks.voice.voiceMode.mockReturnValue('auto');
      await delivery.deliver(message({ attachments: [VOICE_MESSAGE] }));
      expect(lastSent()).toContain(voiceNote(i18n.profile.englishName));
      expect(triggers.take([lastUuid()])).toBe('voice');
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', TEXT, { kind: 'voice' });
    });
  });

  describe('continueAfterLimit', () => {
    it('no queued message: one turn with the note to continue, as the owner’s task', async () => {
      await delivery.continueAfterLimit([]);
      expect(lastSent()).toBe(
        `[The plan limit has reset; continue the owner's last task from where you stopped.]\n\n${chatLanguageNote(i18n.current)}`
      );
      expect(mocks.state.turn?.owner).toBe(true);
      expect(mocks.state.lastPrompt).toBe(lastSent());
      expect(mocks.chatLog.append).not.toHaveBeenCalled();
    });

    it('queued messages: the note first, then each in its order, in the same turn; logged as the owner’s', async () => {
      mocks.incoming.buildPrompt
        .mockResolvedValueOnce('first')
        .mockResolvedValueOnce('')
        .mockResolvedValueOnce('second');
      mocks.activity.fastLaneNote.mockResolvedValue(LANE_NOTE);

      await delivery.continueAfterLimit([
        message({ message_id: 1 }),
        message({ message_id: 2, text: '' }),
        message({ message_id: 3, attachments: [VOICE_MESSAGE] }),
      ]);

      expect(sent()).toHaveLength(1);
      expect(lastSent()).toBe(
        `${LANE_NOTE}\n\n[The plan limit has reset; continue the owner's last task from where you stopped, then take the owner's messages below, sent while the limit lasted (oldest first): they may change or add to that task.]\n\n[Queued message 1 of 2]\nfirst\n\n[Queued message 2 of 2]\nsecond\n\n${chatLanguageNote(i18n.current)}`
      );
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', 'first', { kind: 'text' });
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', 'second', { kind: 'voice' });
      expect(triggers.take([lastUuid()])).toBe('voice');
    });

    it('no task interrupted (only refused messages): the messages to answer, no note to continue; none: no turn', async () => {
      mocks.incoming.buildPrompt.mockResolvedValueOnce('first');

      await delivery.continueAfterLimit([message({ message_id: 1 })], false);

      expect(lastSent()).toBe(
        `[The plan limit has reset. The owner's messages below were sent while it lasted (oldest first) and none has been answered yet: answer them now.]\n\n[Queued message 1 of 1]\nfirst\n\n${chatLanguageNote(i18n.current)}`
      );
      mocks.incoming.buildPrompt.mockResolvedValueOnce('');
      await delivery.continueAfterLimit([message({ message_id: 2, text: '' })], false);
      expect(sent()).toHaveLength(1);
    });

    it("Claude's own turn for background results refused: its notifications again, then the queue; never the owner's in the log", async () => {
      mocks.incoming.buildPrompt.mockResolvedValueOnce('first');

      await delivery.continueAfterLimit([message({ message_id: 1 })], true, NOTIFICATION);

      expect(lastSent()).toBe(
        `[The plan limit has reset. Your last turn, started by the background task notifications below (not by the owner), was refused by the limit before you could act on them: take them now and continue the owner's task from there. Any owner's messages sent while the limit lasted follow them (oldest first).]\n\n${NOTIFICATION}\n\n[Queued message 1 of 1]\nfirst\n\n${chatLanguageNote(i18n.current)}`
      );
      expect(mocks.chatLog.append).toHaveBeenCalledTimes(1);
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', 'first', { kind: 'text' });
    });

    it('a turn already running (Claude Code started one itself): read at its next step', async () => {
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.continueAfterLimit([]);
      expect(sent().at(-1)).toMatchObject({ priority: 'next' });
      expect(mocks.state.turn?.owner).toBe(true);
    });
  });

  describe('answerPending', () => {
    it("the owner's text answers the waiting question", async () => {
      mocks.incoming.spokenText.mockResolvedValue(TEXT);
      await delivery.answerPending(message());
      expect(mocks.interactions.answerText).toHaveBeenCalledWith(TEXT);
    });
  });

  describe('onRetryButton', () => {
    it('a stale button: said', async () => {
      await delivery.onRetryButton(MESSAGE_ID, RETRY_ID);
      expect(mocks.chat.editButtons).toHaveBeenCalledWith(MESSAGE_ID);
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.retryStale'));
    });

    it('idle: the prompt again as a new turn, once', async () => {
      mocks.state.retryPrompts.set(RETRY_ID, { text: PROMPT, trigger: 'voice' });
      await delivery.onRetryButton(MESSAGE_ID, RETRY_ID);
      expect(lastSent()).toBe(PROMPT);
      // The answer to the retried voice message is spoken as the first one would have been
      expect(triggers.take([lastUuid()])).toBe('voice');
      expect(mocks.state.retryPrompts.has(RETRY_ID)).toBe(false);
      expect(mocks.state.turn).not.toBeNull();
    });

    it('during a turn: read at its next step; under the plan limit: the limit message', async () => {
      mocks.state.retryPrompts.set(RETRY_ID, { text: PROMPT, trigger: 'voice' });
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.onRetryButton(MESSAGE_ID, RETRY_ID);
      expect(sent().at(-1)).toMatchObject({ priority: 'next' });

      mocks.state.retryPrompts.set(RETRY_ID, { text: PROMPT, trigger: 'voice' });
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);
      await delivery.onRetryButton(MESSAGE_ID, RETRY_ID);
      expect(mocks.chat.say).toHaveBeenCalledWith(LIMIT_TEXT);
    });
  });

  describe('stopTurn', () => {
    it('nothing running: said', async () => {
      await delivery.stopTurn(message({ text: '/stop' }));
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.nothingRunning', { why: '' }));
      expect(session.interrupt).not.toHaveBeenCalled();
    });

    it('a turn running: interrupted, with the reason of an interrupt', async () => {
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.stopTurn(message({ text: '/stop', interrupt: true, reason: STOP_REASON }));
      const why = ` (${STOP_REASON})`;
      expect(session.interrupt).toHaveBeenCalled();
      expect(mocks.state.stoppedByOwner).toBe(true);
      expect(mocks.chatLog.append).toHaveBeenCalledWith('owner', `/stop${why}`, { kind: 'text' });
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.turnStopped', { why }));
    });
  });

  describe('compact', () => {
    it('during a turn: after it', async () => {
      mocks.state.turn = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
      await delivery.compact();
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.compactAfterTurn'));
    });

    it('idle: /compact with the instructions, the context before kept for the report', async () => {
      mocks.settings.contextUsage.mockResolvedValue(null);
      await delivery.compact(` ${INSTRUCTIONS} `);
      expect(lastSent()).toBe(`/compact ${INSTRUCTIONS}`);
      expect(mocks.state.compacting).toEqual({ before: null });
      expect(mocks.state.turn).not.toBeNull();
    });
  });

  describe('handleIdleWatchdog', () => {
    it('outdated or no background task: ignored', () => {
      mocks.state.lastAnswerAt = LAST_ANSWER;
      delivery.handleIdleWatchdog(message({ lastAnswerAt: LAST_ANSWER, minutes: MINUTES }));
      delivery.handleIdleWatchdog(message({ lastAnswerAt: 'older', minutes: MINUTES }));
      expect(sent()).toHaveLength(0);
    });

    it('background tasks keep the worker up: Claude gets the list and a turn starts', () => {
      mocks.state.lastAnswerAt = LAST_ANSWER;
      mocks.state.backgroundTasks.set(TASK_ID, {
        type: 'bash',
        description: '',
        since: Date.now(),
      });
      delivery.handleIdleWatchdog(message({ lastAnswerAt: LAST_ANSWER, minutes: MINUTES }));
      expect(lastSent()).toMatch(new RegExp(`${MINUTES} min ago`));
      expect(lastSent()).toContain(`(task id ${TASK_ID})`);
      expect(mocks.state.turn).not.toBeNull();
    });

    it('under the plan limit: no turn (Claude would be refused), the idle timer stops the worker', () => {
      mocks.state.lastAnswerAt = LAST_ANSWER;
      mocks.state.backgroundTasks.set(TASK_ID, { type: 'bash', description: '', since: 0 });
      mocks.limits.limitInForce.mockReturnValue(true);
      delivery.handleIdleWatchdog(message({ lastAnswerAt: LAST_ANSWER, minutes: MINUTES }));
      expect(sent()).toHaveLength(0);
      expect(mocks.state.turn).toBeNull();
    });
  });
});
