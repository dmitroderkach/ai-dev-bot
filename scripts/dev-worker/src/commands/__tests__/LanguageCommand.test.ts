import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { FAILURES } from '../../constants/failures';
import { LANGUAGES, type Language } from '../../constants/i18n';
import { BestEffort } from '../../core/BestEffort';
import { FailureReporter } from '../../core/FailureReporter';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/chat/Chat';
import { ChatMenu } from '../../services/chat/ChatMenu';
import { createTestContainer, registerTestLanguage, TEST_LANGUAGE } from '../../test-utils';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import { LanguageCommand } from '../LanguageCommand';

const MESSAGE_ID = 41;
/** Buttons per row of the /language menu. */
const PER_ROW = 2;
const ENGLISH = { text: '🇬🇧 English', callback_data: 'lang:en' };
const UKRAINIAN = { text: '🇺🇦 Українська', callback_data: 'lang:uk' };
/** The codes as the menu and the usage name them: every registered language. */
const codes = () => LANGUAGES.join(' | ');

/** The keyboard of the menu: a button per registered language in the registry's order, PER_ROW to a row. */
function expectMenu(keyboard: InlineKeyboard, current: Language): InlineButton[] {
  const rows = keyboard.inline_keyboard;
  for (const row of rows) expect(row.length).toBeLessThanOrEqual(PER_ROW);
  const buttons = rows.flat();
  expect(buttons.map(({ callback_data }) => callback_data)).toEqual(
    LANGUAGES.map((language) => `lang:${language}`)
  );
  expect(buttons.filter(({ text }) => text.startsWith('✅ '))).toEqual([
    expect.objectContaining({ callback_data: `lang:${current}` }),
  ]);
  return buttons;
}

/** The keyboard the last sayHtml / editHtml of `chat` carried. */
const keyboardOf = (call: unknown[] | undefined): InlineKeyboard => call?.at(-1) as InlineKeyboard;

describe('LanguageCommand', () => {
  let chat: MockProxy<Chat>;
  let menu: MockProxy<ChatMenu>;
  let failures: MockProxy<FailureReporter>;
  let i18n: Translator;
  let command: LanguageCommand;
  let persist: Mock<(language: Language) => Promise<void>>;

  beforeEach(() => {
    chat = mock<Chat>();
    menu = mock<ChatMenu>();
    failures = mock<FailureReporter>();
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(ChatMenu).toInstance(menu);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    container.bind(LanguageCommand).toSelf();
    command = container.get(LanguageCommand);
    i18n = container.get(Translator);
    persist = vi.fn<(language: Language) => Promise<void>>().mockResolvedValue(undefined);
    command.persist = persist;
  });

  it('/language: the language now and a button per language', async () => {
    await command.command('');
    expect(chat.sayHtml).toHaveBeenCalledWith(
      `🌐 Chat language: <b>English</b>\n<i>Or as text: /language ${codes()}</i>`,
      expect.anything()
    );
    const buttons = expectMenu(keyboardOf(chat.sayHtml.mock.calls[0]), 'en');
    expect(buttons).toContainEqual({ ...ENGLISH, text: `✅ ${ENGLISH.text}` });
    expect(buttons).toContainEqual(UKRAINIAN);
    expect(persist).not.toHaveBeenCalled();
  });

  it('/language uk: saved, then the chat speaks it', async () => {
    await command.command('uk');
    expect(persist).toHaveBeenCalledWith('uk');
    expect(i18n.current).toBe('uk');
    expect(chat.say).toHaveBeenCalledWith('🌐 Мова чату: Українська');
    expect(menu.set).toHaveBeenCalledExactlyOnceWith('uk');
  });

  it('the pinned status is redrawn once the chat speaks the new language', async () => {
    const languageAtRedraw: string[] = [];
    command.onChanged = () => languageAtRedraw.push(i18n.current);
    await command.command('uk');
    expect(languageAtRedraw).toEqual(['uk']);
    await command.onButton(MESSAGE_ID, 'en');
    expect(languageAtRedraw).toEqual(['uk', 'en']);
  });

  it('a language not saved redraws nothing', async () => {
    const onChanged = vi.fn();
    command.onChanged = onChanged;
    persist.mockRejectedValue(new Error('S3 down'));
    await command.command('uk');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a failed menu update is best effort: the language still changes', async () => {
    menu.set.mockRejectedValue(new Error('Telegram setMyCommands: 429'));
    await command.command('uk');
    expect(i18n.current).toBe('uk');
    expect(chat.say).toHaveBeenCalledWith('🌐 Мова чату: Українська');
    expect(failures.bestEffortFailed).toHaveBeenCalledWith(
      expect.objectContaining({ service: FAILURES.TELEGRAM_SERVICE, operation: 'setMyCommands' })
    );
  });

  it('accepts a language name', async () => {
    i18n.setLanguage('uk');
    await command.command('English');
    expect(persist).toHaveBeenCalledWith('en');
    expect(chat.say).toHaveBeenCalledWith('🌐 Chat language: English');
  });

  it('an unknown language: the usage, nothing saved', async () => {
    await command.command('klingon');
    expect(chat.say).toHaveBeenCalledWith(`ℹ️ /language ${codes()}`);
    expect(persist).not.toHaveBeenCalled();
    expect(i18n.current).toBe('en');
    expect(menu.set).not.toHaveBeenCalled();
  });

  it('a failed save: told in the old language, the language stays', async () => {
    persist.mockRejectedValue(new Error('S3 down'));
    await command.command('uk');
    expect(chat.say).toHaveBeenCalledWith('⚠️ The language was not saved: S3 down');
    expect(i18n.current).toBe('en');
    expect(menu.set).not.toHaveBeenCalled();
  });

  it('a button: saved, the menu redrawn in the new language', async () => {
    await command.onButton(MESSAGE_ID, 'uk');
    expect(persist).toHaveBeenCalledWith('uk');
    expect(menu.set).toHaveBeenCalledExactlyOnceWith('uk');
    expect(chat.editHtml).toHaveBeenCalledWith(
      MESSAGE_ID,
      `🌐 Мова чату: <b>Українська</b>\n<i>Або текстом: /language ${codes()}</i>`,
      expect.anything()
    );
    const buttons = expectMenu(keyboardOf(chat.editHtml.mock.calls[0]), 'uk');
    expect(buttons).toContainEqual(ENGLISH);
    expect(buttons).toContainEqual({ ...UKRAINIAN, text: `✅ ${UKRAINIAN.text}` });
  });

  it('a stale button of no language only redraws the menu', async () => {
    await command.onButton(MESSAGE_ID, 'zz');
    expect(persist).not.toHaveBeenCalled();
    expect(chat.editHtml).toHaveBeenCalledWith(MESSAGE_ID, expect.any(String), expect.anything());
    expectMenu(keyboardOf(chat.editHtml.mock.calls[0]), 'en');
  });

  describe('a language added to the registry (no code change)', () => {
    let unregister: () => void;
    const label = `${TEST_LANGUAGE.FLAG} ${TEST_LANGUAGE.OWN_NAME}`;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('gets its button, in rows; the usage names its code', async () => {
      await command.command('');
      expect(codes().endsWith(` | ${TEST_LANGUAGE.CODE}`)).toBe(true);
      expect(chat.sayHtml.mock.calls[0][0]).toContain(`/language ${codes()}`);
      const buttons = expectMenu(keyboardOf(chat.sayHtml.mock.calls[0]), 'en');
      expect(buttons).toContainEqual({ text: label, callback_data: `lang:${TEST_LANGUAGE.CODE}` });
      expect(keyboardOf(chat.sayHtml.mock.calls[0]).inline_keyboard.length).toBeGreaterThan(1);
      await command.command('klingon');
      expect(chat.say).toHaveBeenCalledWith(`ℹ️ /language ${codes()}`);
    });

    it('its button and its code, own name and English name switch the chat to it', async () => {
      await command.onButton(MESSAGE_ID, TEST_LANGUAGE.CODE);
      expect(persist).toHaveBeenCalledWith(TEST_LANGUAGE.CODE);
      expect(i18n.current).toBe(TEST_LANGUAGE.CODE);
      expect(menu.set).toHaveBeenCalledWith(TEST_LANGUAGE.CODE);
      expect(chat.editHtml.mock.calls[0][1]).toBe(
        `${TEST_LANGUAGE.MARKER}🌐 Chat language: <b>${TEST_LANGUAGE.OWN_NAME}</b>\n` +
          `<i>Or as text: /language ${codes()}</i>`
      );
      expectMenu(keyboardOf(chat.editHtml.mock.calls[0]), TEST_LANGUAGE.CODE);
      for (const name of [TEST_LANGUAGE.CODE, TEST_LANGUAGE.OWN_NAME, TEST_LANGUAGE.ENGLISH_NAME]) {
        i18n.setLanguage('en');
        await command.command(name);
        expect(i18n.current).toBe(TEST_LANGUAGE.CODE);
      }
      expect(chat.say).toHaveBeenLastCalledWith(
        `${TEST_LANGUAGE.MARKER}🌐 Chat language: ${TEST_LANGUAGE.OWN_NAME}`
      );
    });
  });
});
