import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TelegramSetup } from '../TelegramSetup';
import { SecretsProvider } from '../../clients/aws/SecretsProvider';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { BOT_COMMANDS } from '../../constants/botCommands';
import { createTestContainer, registerTestLanguage } from '../../test-utils';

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
    expect(telegram.call).toHaveBeenNthCalledWith(3, 'getWebhookInfo', {}, NO_CHAT);
    expect(telegram.call).toHaveBeenCalledTimes(3);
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

  describe('a language added to the registry', () => {
    let unregister: () => void;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('gets no menu of its own: only the default menu, no language_code', async () => {
      secrets.get.mockResolvedValue(JSON.stringify({ telegram_webhook_secret: KEPT_SECRET }));
      telegram.call.mockResolvedValue({});
      await setup.run(TARGET, print);
      const menus = telegram.call.mock.calls.filter(([method]) => method === 'setMyCommands');
      expect(menus).toEqual([['setMyCommands', { commands: BOT_COMMANDS }, NO_CHAT]]);
    });
  });
});
