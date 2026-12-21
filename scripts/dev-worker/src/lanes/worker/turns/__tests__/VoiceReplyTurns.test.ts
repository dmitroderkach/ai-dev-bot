import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { createTestContainer } from '../../../../test-utils';
import {
  bindTurnDeliveryMocks,
  SENT_MESSAGE_ID,
  TEST_TTS_KEY,
  type TurnDeliveryMocks,
} from '../../__tests__/__mocks__/TurnTracker.mock';
import { MessageDelivery, type QueuedMessage } from '../../session/MessageDelivery';
import type { AgentView } from '../../session/WorkerState';
import { TurnTracker } from '../TurnTracker';

const TOOL_ID = 'tool-1';
const VOICE_NOTE = '[Voice reply:';
const VOICE: QueuedMessage = { attachments: [{ kind: 'voice', file_id: 'voice-1' }] };
const TEXT: QueuedMessage = { text: 'and the tests?' };
const HANDED_OVER_VOICE: QueuedMessage = { text: 'Task: deploy', handover: true, spoken: true };
const VIEW: AgentView = {
  taskId: 'a1',
  steps: [],
  stepsMessage: null,
  texts: [],
  sending: Promise.resolve(),
};

/**
 * The voice reply over the worker's turns (mode auto): MessageDelivery and TurnTracker together, the end of each turn
 * naming the messages it read, as Claude Code's result does.
 */
describe('voice replies over the turns', () => {
  let mocks: TurnDeliveryMocks;
  let delivery: MessageDelivery;
  let turns: TurnTracker;
  let session: MockProxy<Query>;

  beforeEach(() => {
    const container = createTestContainer();
    mocks = bindTurnDeliveryMocks(container);
    mocks.env.GOOGLE_TTS_API_KEY = TEST_TTS_KEY;
    session = mock<Query>();
    mocks.state.session = session;
    mocks.voice.voiceMode.mockReturnValue('auto');
    mocks.voice.splitVoiceBlock.mockImplementation((text) => ({ text, spoken: text }));
    mocks.incoming.buildPrompt.mockResolvedValue('the prompt');
    delivery = container.get(MessageDelivery);
    turns = container.get(TurnTracker);
  });

  /** The uuid of the n-th message sent to Claude, and its text. */
  const uuid = (n: number): string => String(mocks.input['queue'][n].uuid);
  const prompt = (n: number): string => String(mocks.input['queue'][n].message.content);
  /** A turn ends with `answer`, having read the messages `read` (their places in Claude's input). */
  const answer = (text: string, ...read: number[]): Promise<void> =>
    turns.finishTurn({
      subtype: 'success',
      result: text,
      ...(read.length ? { user_message_uuids: read.map(uuid) } : {}),
    });
  /** A turn ends cut off, with no answer. */
  const cutOff = (...read: number[]): Promise<void> =>
    turns.finishTurn({
      subtype: 'error_during_execution',
      is_error: true,
      result: '',
      user_message_uuids: read.map(uuid),
    });
  const spoken = (): string[] => mocks.voiceReplies.enqueue.mock.calls.map(([text]) => text);

  it('two voice messages, the second during the first turn, answered separately: two voice replies', async () => {
    await delivery.deliver(VOICE);
    await delivery.deliver(VOICE);
    await answer('one', 0);
    await answer('two', 1);
    expect(spoken()).toEqual(['one', 'two']);
  });

  it('both read by one turn: one voice reply', async () => {
    await delivery.deliver(VOICE);
    await delivery.deliver(VOICE);
    await answer('both', 0, 1);
    expect(spoken()).toEqual(['both']);
  });

  it('a text message after a voice one: no voice note and no voice, unless one answer covers both', async () => {
    await delivery.deliver(VOICE);
    await delivery.deliver(TEXT);
    expect(prompt(0)).toContain(VOICE_NOTE);
    expect(prompt(1)).not.toContain(VOICE_NOTE);
    await answer('one', 0);
    await answer('two', 1);
    expect(spoken()).toEqual(['one']);

    await delivery.deliver(TEXT);
    await delivery.deliver(VOICE);
    await answer('both', 2, 3);
    expect(spoken()).toEqual(['one', 'both']);
  });

  it('a voice message the fast lane handed over counts as voice', async () => {
    await delivery.deliver(HANDED_OVER_VOICE);
    await answer('deployed', 0);
    expect(spoken()).toEqual(['deployed']);
  });

  it('a turn no message started (a background task ended): silent in auto, spoken in on; the queue keeps its voice', async () => {
    await delivery.deliver(VOICE);
    await answer('the task ended');
    expect(spoken()).toEqual([]);
    mocks.voice.voiceMode.mockReturnValue('on');
    await answer('the task ended again');
    mocks.voice.voiceMode.mockReturnValue('auto');
    await answer('one', 0);
    expect(spoken()).toEqual(['the task ended again', 'one']);
  });

  describe('a turn that ends without its answer', () => {
    it('/stop: its voice ends with it; a voice message queued behind it keeps its own', async () => {
      await delivery.deliver(VOICE);
      await delivery.stopTurn({ text: '/stop' });
      await cutOff(0);
      await delivery.deliver(TEXT);
      await answer('text answer', 1);
      expect(spoken()).toEqual([]);

      await delivery.deliver(VOICE);
      await delivery.deliver(TEXT);
      await delivery.deliver(VOICE);
      await delivery.stopTurn({ text: '/stop' });
      await cutOff(2);
      await answer('text answer', 3);
      await answer('voice answer', 4);
      expect(spoken()).toEqual(['voice answer']);
    });

    it('cut off by the next message: that answer is for both, so it is spoken', async () => {
      await delivery.deliver(VOICE);
      await delivery.deliver(TEXT);
      await cutOff(0);
      await answer('both', 1);
      expect(spoken()).toEqual(['both']);
    });

    it('a compaction: the voice message that came meanwhile is spoken with its own answer', async () => {
      await delivery.compact();
      await delivery.deliver(VOICE);
      await answer('', 0);
      await answer('one', 1);
      expect(spoken()).toEqual(['one']);
    });

    it('held while a subagent is shown: not spoken, nor is a later text answer', async () => {
      await delivery.deliver(VOICE);
      mocks.state.viewing = VIEW;
      await answer('held', 0);
      mocks.state.viewing = null;
      await delivery.deliver(TEXT);
      await answer('text answer', 1);
      expect(mocks.state.heldAnswers).toEqual(['held']);
      expect(spoken()).toEqual([]);
    });
  });

  describe('while a message is being prepared', () => {
    /** Deliver `message`; `meanwhile` runs while its notes are read (withNotes waits for S3 and GitHub). */
    async function deliverWith(
      message: QueuedMessage,
      meanwhile: () => Promise<void>
    ): Promise<void> {
      mocks.activity.fastLaneNote.mockImplementationOnce(async () => {
        await meanwhile();
        return null;
      });
      await delivery.deliver(message);
    }

    it('the running turn ends: its answer takes only its own trigger, the message starts a turn with its own', async () => {
      await delivery.deliver(TEXT);
      await deliverWith(VOICE, () => answer('text answer', 0));
      await answer('voice answer', 1);
      expect(spoken()).toEqual(['voice answer']);
    });

    it('/stop ends the running turn: the message keeps its voice', async () => {
      await delivery.deliver(VOICE);
      await deliverWith(VOICE, async () => {
        await delivery.stopTurn({ text: '/stop' });
        await cutOff(0);
      });
      await answer('two', 1);
      expect(spoken()).toEqual(['two']);
    });

    it('another message is delivered first: each keeps its own', async () => {
      await deliverWith(VOICE, () => delivery.deliver(TEXT));
      await answer('text answer', 0);
      await answer('voice answer', 1);
      expect(spoken()).toEqual(['voice answer']);
    });

    it('the session is lost: the message waits for the next one and is spoken', async () => {
      await delivery.deliver(TEXT);
      await deliverWith(VOICE, async () => {
        mocks.state.turn = null;
        mocks.input.detach();
      });
      await answer('voice answer', 1);
      expect(spoken()).toEqual(['voice answer']);
    });

    it('the turn ends while its commands go to the background: the message starts its own turn', async () => {
      await delivery.deliver(TEXT);
      mocks.state.foregroundToolIds.add(TOOL_ID);
      session.backgroundTasks.mockImplementationOnce(async () => {
        await answer('text answer', 0);
        return true;
      });
      await delivery.deliver(VOICE);
      expect(mocks.input['queue'][1]).not.toHaveProperty('priority');
      expect(mocks.state.turn).toMatchObject({ owner: true });
      await answer('voice answer', 1);
      expect(mocks.voiceReplies.enqueue).toHaveBeenCalledExactlyOnceWith(
        'voice answer',
        SENT_MESSAGE_ID
      );
    });

    it('the next message goes out while the answer before it is being sent: its voice is not taken', async () => {
      await delivery.deliver(TEXT);
      mocks.workerChat.edit.mockImplementationOnce(async () => {
        await delivery.deliver(VOICE);
        return true as never;
      });
      await answer('text answer', 0);
      await answer('voice answer', 1);
      expect(spoken()).toEqual(['voice answer']);
    });
  });
});
