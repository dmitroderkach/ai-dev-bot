import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../clients/aws/StateStore';
import { TelegramClient } from '../../../clients/telegram/TelegramClient';
import { FAST_LANE } from '../../../constants/fastLane';
import { BestEffort } from '../../../core/BestEffort';
import { BOT_COMMANDS } from '../../../constants/botCommands';
import type { Language } from '../../../constants/i18n';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import { Config } from '../../../core/Config';
import type { Container } from '../../../di/container';
import { createTestContainer, registerTestLanguage, TEST_LANGUAGE } from '../../../test-utils';
import { LimitSimulationScope } from '../../limits/LimitSimulationScope';
import { botCommands, ChatMenu, menuHash, type MenuCommand } from '../ChatMenu';

const OWNER_CHAT = '123456';
const NO_CHAT = { chat: false };
const CHAT_SCOPE = { type: 'chat', chat_id: OWNER_CHAT };
/** The template's own repository as GITHUB_REPO may spell it (any case). */
const TEMPLATE_REPO_MIXED_CASE = 'DmitroDerkach/AI-Dev-Bot';
const OTHER_REPO = 'example-owner/example-project';
const describeUp = (language: Language) =>
  botCommands(language).find(({ command }) => command === 'up')?.description;
const names = (commands: readonly { command: string }[]) => commands.map(({ command }) => command);
/** The body of a setMyCommands call. */
type MenuBody = { commands: MenuCommand[] };

describe('ChatMenu', () => {
  let container: Container;
  let telegram: MockProxy<TelegramClient>;
  let store: MockProxy<StateStore>;
  let menu: ChatMenu;
  /** What the conditional write of the menu's record found and stored (null: nothing written). */
  let current: string | null;
  let written: string | null;

  /** The menu of a stack serving `repo` (GITHUB_REPO; undefined: unset). */
  function menuFor(repo: string | undefined): ChatMenu {
    container.bind(Config).toInstance(new Config(repo === undefined ? {} : { GITHUB_REPO: repo }));
    container.bind(LimitSimulationScope).toSelf();
    container.bind(ChatMenu).toSelf();
    return container.get(ChatMenu);
  }

  beforeEach(() => {
    telegram = mock<TelegramClient>();
    Object.defineProperty(telegram, 'chat', { get: () => OWNER_CHAT });
    container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    store = mock<StateStore>();
    current = null;
    written = null;
    store.update.mockImplementation(async (_key, change) => (written = change(current) ?? null));
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    container.bind(StateStore).toInstance(store);
    container.bind(BestEffort).toInstance(bestEffort);
    menu = menuFor(OTHER_REPO);
  });

  it('the menu of each language: the same commands, English by default, Ukrainian from its catalogue', () => {
    expect(botCommands('en')).toEqual(BOT_COMMANDS.map((entry) => ({ ...entry })));
    const uk = botCommands('uk');
    expect(names(uk)).toEqual(names(BOT_COMMANDS));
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

  describe('/simlimit: only in the chat menu of the template’s own stack', () => {
    it('the template’s repository (any case): /simlimit last, in the chat language', async () => {
      const own = menuFor(TEMPLATE_REPO_MIXED_CASE);
      await own.set('uk');

      const [, body] = telegram.call.mock.calls[0];
      const { commands } = body as MenuBody;
      expect(names(commands)).toEqual([...names(BOT_COMMANDS), LIMIT_SIMULATION.COMMAND]);
      expect(commands.at(-1)?.description).toMatch(/^Імітувати ліміт Claude/);
      expect(own.commands('en')).toEqual(botCommands('en', true));
    });

    it('another repository or none: never', () => {
      expect(names(menuFor(OTHER_REPO).commands('en'))).toEqual(names(BOT_COMMANDS));
      expect(names(menuFor(undefined).commands('en'))).toEqual(names(BOT_COMMANDS));
    });

    it('the default list (BOT_COMMANDS, setup-telegram) never has it', () => {
      expect(names(BOT_COMMANDS)).not.toContain(LIMIT_SIMULATION.COMMAND);
    });
  });

  it('set records the menu (its hash, a conditional write): left as it is when the same one is recorded', async () => {
    await menu.set('en');
    expect(store.update).toHaveBeenCalledWith(FAST_LANE.CHAT_MENU_KEY, expect.any(Function));
    expect(JSON.parse(String(written))).toEqual({ hash: menuHash(botCommands('en')) });

    current = String(written);
    await menu.set('en');
    expect(written).toBeNull();
  });

  it('isCurrent: the menu in the language is the one recorded; none or another is not', async () => {
    store.getJson.mockResolvedValueOnce({ hash: menuHash(botCommands('en')) });
    expect(await menu.isCurrent('en')).toBe(true);
    store.getJson.mockResolvedValueOnce({ hash: menuHash(botCommands('en')) });
    expect(await menu.isCurrent('uk')).toBe(false);
    store.getJson.mockResolvedValueOnce(null);
    expect(await menu.isCurrent('en')).toBe(false);
    expect(store.getJson).toHaveBeenCalledWith(FAST_LANE.CHAT_MENU_KEY);
  });

  it('menuHash: the same menu the same hash; another language or command another one', () => {
    expect(menuHash(botCommands('en'))).toBe(menuHash(botCommands('en')));
    expect(menuHash(botCommands('en'))).not.toBe(menuHash(botCommands('uk')));
    expect(menuHash(botCommands('en'))).not.toBe(menuHash(botCommands('en', true)));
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
