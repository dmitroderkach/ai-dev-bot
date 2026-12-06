import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { Language } from '../../constants/i18n';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/Chat';
import { createTestContainer } from '../../test-utils';
import { LanguageCommand } from '../LanguageCommand';

const MESSAGE_ID = 41;
const MENU_ROW = [
  { text: '✅ 🇬🇧 English', callback_data: 'lang:en' },
  { text: '🇺🇦 Українська', callback_data: 'lang:uk' },
];

describe('LanguageCommand', () => {
  let chat: MockProxy<Chat>;
  let i18n: Translator;
  let command: LanguageCommand;
  let persist: Mock<(language: Language) => Promise<void>>;

  beforeEach(() => {
    chat = mock<Chat>();
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(LanguageCommand).toSelf();
    command = container.get(LanguageCommand);
    i18n = container.get(Translator);
    persist = vi.fn<(language: Language) => Promise<void>>().mockResolvedValue(undefined);
    command.persist = persist;
  });

  it('/language: the language now and a button per language', async () => {
    await command.command('');
    expect(chat.sayHtml).toHaveBeenCalledWith(
      '🌐 Chat language: <b>English</b>\n<i>Or as text: /language en | uk</i>',
      { inline_keyboard: [MENU_ROW] }
    );
    expect(persist).not.toHaveBeenCalled();
  });

  it('/language uk: saved, then the chat speaks it', async () => {
    await command.command('uk');
    expect(persist).toHaveBeenCalledWith('uk');
    expect(i18n.current).toBe('uk');
    expect(chat.say).toHaveBeenCalledWith('🌐 Мова чату: Українська');
  });

  it('accepts a language name', async () => {
    i18n.setLanguage('uk');
    await command.command('English');
    expect(persist).toHaveBeenCalledWith('en');
    expect(chat.say).toHaveBeenCalledWith('🌐 Chat language: English');
  });

  it('an unknown language: the usage, nothing saved', async () => {
    await command.command('klingon');
    expect(chat.say).toHaveBeenCalledWith('ℹ️ /language en | uk');
    expect(persist).not.toHaveBeenCalled();
    expect(i18n.current).toBe('en');
  });

  it('a failed save: told in the old language, the language stays', async () => {
    persist.mockRejectedValue(new Error('S3 down'));
    await command.command('uk');
    expect(chat.say).toHaveBeenCalledWith('⚠️ The language was not saved: S3 down');
    expect(i18n.current).toBe('en');
  });

  it('a button: saved, the menu redrawn in the new language', async () => {
    await command.onButton(MESSAGE_ID, 'uk');
    expect(persist).toHaveBeenCalledWith('uk');
    expect(chat.editHtml).toHaveBeenCalledWith(
      MESSAGE_ID,
      '🌐 Мова чату: <b>Українська</b>\n<i>Або текстом: /language en | uk</i>',
      {
        inline_keyboard: [
          [
            { text: '🇬🇧 English', callback_data: 'lang:en' },
            { text: '✅ 🇺🇦 Українська', callback_data: 'lang:uk' },
          ],
        ],
      }
    );
  });

  it('a stale button of no language only redraws the menu', async () => {
    await command.onButton(MESSAGE_ID, 'xx');
    expect(persist).not.toHaveBeenCalled();
    expect(chat.editHtml).toHaveBeenCalledWith(MESSAGE_ID, expect.any(String), {
      inline_keyboard: [MENU_ROW],
    });
  });
});
