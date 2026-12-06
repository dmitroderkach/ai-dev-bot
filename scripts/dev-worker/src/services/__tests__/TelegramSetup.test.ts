import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { botCommands, TelegramSetup } from '../TelegramSetup';
import { SecretsProvider } from '../../clients/SecretsProvider';
import { TelegramClient } from '../../clients/TelegramClient';
import { BOT_COMMANDS } from '../../constants/botCommands';
import { DEFAULT_LANGUAGE, LANGUAGES } from '../../constants/i18n';
import { createTestContainer, registerTestLanguage, TEST_LANGUAGE } from '../../test-utils';

const TARGET = { webhookUrl: 'https://dev-bot.example/', devSecret: 'p-dev-worker' };
const KEPT_SECRET = 'kept-webhook-secret';
const HEX_64 = /^[0-9a-f]{64}$/;
const NO_CHAT = { chat: false };

describe('TelegramSetup', () => {
  let telegram: MockProxy<TelegramClient>;
  let secrets: MockProxy<SecretsProvider>;
  let setup: TelegramSetup;
  let print: ReturnType<typeof vi.fn<(line: string) => void>>;

  beforeEach(() => {
    telegram = mock<TelegramClient>();
    secrets = mock<SecretsProvider>();
    print = vi.fn<(line: string) => void>();
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(SecretsProvider).toInstance(secrets);
    container.bind(TelegramSetup).toSelf();
    setup = container.get<TelegramSetup>(TelegramSetup);
  });

  it('keeps an existing webhook secret, sets the webhook and the command menu', async () => {
    secrets.get.mockResolvedValue(
      JSON.stringify({ other: 'x', telegram_webhook_secret: KEPT_SECRET })
    );
    telegram.call.mockResolvedValue({ url: TARGET.webhookUrl, pending_update_count: 0 });

    await setup.run(TARGET, print);

    expect(secrets.put).not.toHaveBeenCalled();
    expect(telegram.call).toHaveBeenNthCalledWith(
      1,
      'setWebhook',
      {
        url: TARGET.webhookUrl,
        secret_token: KEPT_SECRET,
        allowed_updates: ['message', 'callback_query'],
        max_connections: 1,
        drop_pending_updates: true,
      },
      NO_CHAT
    );
    expect(telegram.call).toHaveBeenNthCalledWith(
      2,
      'setMyCommands',
      { commands: BOT_COMMANDS },
      NO_CHAT
    );
    // A menu for each other registered language, then the webhook info
    const others = LANGUAGES.filter((language) => language !== DEFAULT_LANGUAGE);
    expect(others).toContain('uk');
    others.forEach((language, i) =>
      expect(telegram.call).toHaveBeenNthCalledWith(
        3 + i,
        'setMyCommands',
        { commands: botCommands(language), language_code: language },
        NO_CHAT
      )
    );
    expect(telegram.call).toHaveBeenNthCalledWith(3 + others.length, 'getWebhookInfo', {}, NO_CHAT);
    expect(print.mock.calls.map(([line]) => line)).toEqual([
      'webhook secret: already set',
      'webhook: set',
      `commands: ${BOT_COMMANDS.map(({ command }) => `/${command}`).join(', ')}`,
      'webhook info: url matches=true, pending=0, last error=none',
    ]);
  });

  it('generates and stores the webhook secret on the first run, keeping the other fields', async () => {
    secrets.get.mockResolvedValue(JSON.stringify({ other: 'x' }));
    telegram.call.mockResolvedValue({});

    await setup.run(TARGET, print);

    const stored = JSON.parse(secrets.put.mock.calls[0][1]) as Record<string, string>;
    expect(secrets.put.mock.calls[0][0]).toBe(TARGET.devSecret);
    expect(stored.other).toBe('x');
    expect(stored.telegram_webhook_secret).toMatch(HEX_64);
    expect(telegram.call.mock.calls[0][1]).toMatchObject({
      secret_token: stored.telegram_webhook_secret,
    });
    expect(print).toHaveBeenCalledWith('webhook secret: generated and stored');
  });

  it('stops at a failed step', async () => {
    secrets.get.mockResolvedValue(JSON.stringify({ telegram_webhook_secret: KEPT_SECRET }));
    telegram.call.mockRejectedValueOnce(new Error('Telegram setWebhook: 401 Unauthorized'));

    await expect(setup.run(TARGET, print)).rejects.toThrow('setWebhook');
    expect(telegram.call).toHaveBeenCalledTimes(1);
  });

  it('the menu of each language: the same commands, English by default, Ukrainian from its catalogue', () => {
    expect(botCommands('en')).toEqual(BOT_COMMANDS.map((entry) => ({ ...entry })));
    const uk = botCommands('uk');
    expect(uk.map(({ command }) => command)).toEqual(BOT_COMMANDS.map(({ command }) => command));
    expect(uk.find(({ command }) => command === 'up')?.description).toBe(
      'Підняти воркера (Claude Code)'
    );
    expect(BOT_COMMANDS.some(({ command }) => command === 'language')).toBe(true);
  });

  describe('a language added to the registry (no code change)', () => {
    let unregister: () => void;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('gets its own menu from its catalogue', async () => {
      secrets.get.mockResolvedValue(JSON.stringify({ telegram_webhook_secret: KEPT_SECRET }));
      telegram.call.mockResolvedValue({});
      await setup.run(TARGET, print);
      const menu = botCommands(TEST_LANGUAGE.CODE);
      expect(menu.find(({ command }) => command === 'up')?.description).toBe(
        `${TEST_LANGUAGE.MARKER}${BOT_COMMANDS[0].description}`
      );
      expect(telegram.call).toHaveBeenCalledWith(
        'setMyCommands',
        { commands: menu, language_code: TEST_LANGUAGE.CODE },
        NO_CHAT
      );
    });
  });
});
