import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TelegramClient } from '../../../clients/telegram/TelegramClient';
import { BOT_COMMANDS } from '../../../constants/botCommands';
import type { Language } from '../../../constants/i18n';
import { createTestContainer, registerTestLanguage, TEST_LANGUAGE } from '../../../test-utils';
import { botCommands, ChatMenu } from '../ChatMenu';

const OWNER_CHAT = '123456';
const NO_CHAT = { chat: false };
const CHAT_SCOPE = { type: 'chat', chat_id: OWNER_CHAT };
const describeUp = (language: Language) =>
  botCommands(language).find(({ command }) => command === 'up')?.description;

describe('ChatMenu', () => {
  let telegram: MockProxy<TelegramClient>;
  let menu: ChatMenu;

  beforeEach(() => {
    telegram = mock<TelegramClient>();
    Object.defineProperty(telegram, 'chat', { get: () => OWNER_CHAT });
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(ChatMenu).toSelf();
    menu = container.get(ChatMenu);
  });

  it('the menu of each language: the same commands, English by default, Ukrainian from its catalogue', () => {
    expect(botCommands('en')).toEqual(BOT_COMMANDS.map((entry) => ({ ...entry })));
    const uk = botCommands('uk');
    expect(uk.map(({ command }) => command)).toEqual(BOT_COMMANDS.map(({ command }) => command));
    expect(describeUp('uk')).toBe('Підняти воркера (Claude Code)');
    expect(BOT_COMMANDS.some(({ command }) => command === 'language')).toBe(true);
  });

  it("sets the owner chat's menu (chat scope) in the given language", async () => {
    await menu.set('uk');
    expect(telegram.call).toHaveBeenCalledExactlyOnceWith(
      'setMyCommands',
      { commands: botCommands('uk'), scope: CHAT_SCOPE },
      NO_CHAT
    );
  });

  describe('a language added to the registry (no code change)', () => {
    let unregister: () => void;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('its menu comes from its catalogue', async () => {
      await menu.set(TEST_LANGUAGE.CODE);
      expect(describeUp(TEST_LANGUAGE.CODE)).toBe(
        `${TEST_LANGUAGE.MARKER}${BOT_COMMANDS[0].description}`
      );
      expect(telegram.call).toHaveBeenCalledExactlyOnceWith(
        'setMyCommands',
        { commands: botCommands(TEST_LANGUAGE.CODE), scope: CHAT_SCOPE },
        NO_CHAT
      );
    });
  });
});
