/** Ported from voice-queue.test.mjs (expectations unchanged): the voice replies of both lanes. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../core/BestEffort';
import { Chat } from '../../chat/Chat';
import { IncomingAssembler } from '../../chat/IncomingAssembler';
import { PendingWork } from '../../chat/PendingWork';
import { VoiceReplies, voiceFailureText } from '../VoiceReplies';
import { VoiceService } from '../../VoiceService';
import { createTestContainer, createTranslator, useRealTimers } from '../../../test-utils';

const SLOW_MS = 60;
const FAST_MS = 5;
const ENQUEUE_MAX_MS = 20;
const PARALLEL_MAX_MS = 120;

const later = <T>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

describe('VoiceReplies', () => {
  let voice: MockProxy<VoiceService>;
  let chat: MockProxy<Chat>;
  let pending: PendingWork;
  let replies: VoiceReplies;
  let sent: [string, number | null | undefined][];
  let logged: string[];

  beforeEach(() => {
    voice = mock<VoiceService>();
    chat = mock<Chat>();
    pending = new PendingWork();
    sent = [];
    logged = [];
    chat.sendVoice.mockImplementation(async (audio, _caption, options) => {
      sent.push([String(audio), options?.replyTo]);
      return sent.length;
    });
    chat.say.mockImplementation(async (text) => {
      logged.push(text);
      return { message_id: 0 };
    });
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation(async (_call, action) => action());
    const container = createTestContainer();
    container.bind(VoiceService).toInstance(voice);
    container.bind(Chat).toInstance(chat);
    container.bind(IncomingAssembler).toInstance(mock<IncomingAssembler>());
    container.bind(PendingWork).toInstance(pending);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(VoiceReplies).toSelf();
    replies = container.get<VoiceReplies>(VoiceReplies);
  });

  afterEach(useRealTimers);

  it('voice queue: returns at once, synthesizes in parallel, sends in the order of the answers, as replies', async () => {
    vi.useFakeTimers();
    // The first answer's voice is slow to make, the second one's fast
    voice.synthesizeWithFallback.mockImplementation((speech) =>
      later(speech === 'first' ? SLOW_MS : FAST_MS, Buffer.from(`audio:${speech}`))
    );
    const started = Date.now();
    const one = replies.enqueue('first', 101);
    const two = replies.enqueue('second', 102);
    assert.ok(Date.now() - started < ENQUEUE_MAX_MS, 'enqueue does not wait for the voice');
    assert.equal(pending.busy(), true, 'the invocation stays up while voices are on their way');
    const both = Promise.all([one, two]);
    await vi.runAllTimersAsync();
    await both;
    assert.deepEqual(sent, [
      ['audio:first', 101],
      ['audio:second', 102],
    ]);
    assert.equal(pending.busy(), false);
    assert.ok(Date.now() - started < PARALLEL_MAX_MS, 'the two syntheses ran in parallel');
  });

  it('voice queue: a failed voice is logged and does not hold back the next one', async () => {
    voice.synthesizeWithFallback.mockImplementation(async (speech) => {
      if (speech === 'bad') throw new Error('tts down');
      return Buffer.from(speech);
    });
    await Promise.all([replies.enqueue('bad', 1), replies.enqueue('good', 2)]);
    assert.deepEqual(
      sent.map(([audio]) => audio),
      ['good']
    );
    assert.equal(logged.length, 1);
    assert.match(logged[0], /tts down/);
    assert.equal(logged[0], voiceFailureText(createTranslator(), new Error('tts down')));
    assert.equal(logged[0], '⚠️ The voice reply could not be spoken: tts down');
    assert.equal(
      voiceFailureText(createTranslator('uk'), new Error('tts down')),
      '⚠️ Голосову відповідь не вдалося озвучити: tts down'
    );
  });

  it('voice queue: nothing to say, nothing enqueued', async () => {
    await replies.enqueue('   ', 1);
    assert.equal(voice.synthesizeWithFallback.mock.calls.length, 0);
    assert.equal(pending.busy(), false);
  });
});
