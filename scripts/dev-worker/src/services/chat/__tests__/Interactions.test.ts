import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { createTestContainer, createTranslator } from '../../../test-utils';
import type { TelegramMessage } from '../../../types/telegram';
import { questionKeyboard } from '../../../utils/claude/InteractionKeyboards';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../Chat';
import { Interactions, type PendingEntry } from '../Interactions';

const MESSAGE_ID = 7;
const YES = 'Так';
const NO = 'Ні';

/** One turn of the event loop (the question is sent before its wait starts). */
const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

describe('Interactions', () => {
  let chat: MockProxy<Chat>;
  let interactions: Interactions;
  let translator: Translator;

  beforeEach(() => {
    chat = mock<Chat>();
    chat.sayHtml.mockResolvedValue({ message_id: MESSAGE_ID } as TelegramMessage);
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(Interactions).toSelf();
    interactions = container.get(Interactions);
    translator = container.get(Translator);
  });

  it('gives up and marks a stale button in the chat language', async () => {
    expect(interactions.giveUpText({ aborted: true })).toBe('⌛ Cancelled');
    expect(interactions.giveUpText({ timeout: true })).toBe('⌛ No answer for 60 min');
    expect(await interactions.pendingForButton(MESSAGE_ID, 'q', 'gone')).toBeNull();
    expect(chat.say).toHaveBeenLastCalledWith('ℹ️ This question is no longer relevant');
    translator.setLanguage('uk');
    expect(interactions.giveUpText({ timeout: true })).toBe('⌛ Без відповіді 60 хв');
    await interactions.pendingForButton(MESSAGE_ID, 'q', 'gone');
    expect(chat.say).toHaveBeenLastCalledWith('ℹ️ Це питання вже неактуальне');
  });

  it('a buttons-only question has no own answer; the next text message stays a message', async () => {
    const buttonsOnly = {
      question: 'q',
      options: [{ label: YES }, { label: NO }],
      buttonsOnly: true,
    };
    expect(questionKeyboard(createTranslator(), 'id', 0, buttonsOnly).inline_keyboard).toHaveLength(
      2
    );
    expect(
      questionKeyboard(createTranslator(), 'id', 0, { question: 'q', options: [{ label: YES }] })
        .inline_keyboard
    ).toHaveLength(2);
    const controller = new AbortController();
    const waiting = interactions.askQuestions(
      { questions: [{ question: 'q', header: 'h', options: [{ label: YES }], buttonsOnly: true }] },
      controller.signal
    );
    await tick();
    expect(interactions.getTextTarget()).toBeNull();
    expect(interactions.answersPending({ text: 'a new message' })).toBe(false);
    controller.abort();
    expect((await waiting).behavior).toBe('deny');
  });

  it('a button answers a single-choice question and the message shows the answer', async () => {
    const waiting = interactions.askQuestions({
      questions: [{ question: 'which?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    await tick();
    const data = String(chat.sayHtml.mock.calls[0][1]?.inline_keyboard[0][0].callback_data);
    const entry = interactions.getPending(data.split(':')[1]) as PendingEntry;
    expect(entry.kind).toBe('q');
    await interactions.onQuestionButton(entry, '0.1');
    expect(await waiting).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'which?': 'B' } },
    });
    expect(chat.editHtml).toHaveBeenLastCalledWith(
      MESSAGE_ID,
      expect.stringMatching(/✅ <b>B<\/b>$/)
    );
  });
});
