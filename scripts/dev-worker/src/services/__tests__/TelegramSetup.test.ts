import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TelegramSetup } from '../TelegramSetup';
import { LambdaInvoker } from '../../clients/aws/LambdaInvoker';
import { SecretsProvider } from '../../clients/aws/SecretsProvider';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { FAST_LANE } from '../../constants/fastLane';
import { createTestContainer } from '../../test-utils';

const FAST_LANE_FUNCTION = 'p-prod-fast-lane';
const TARGET = {
  webhookUrl: 'https://dev-bot.example/',
  devSecret: 'p-dev-worker',
  fastLaneFunction: FAST_LANE_FUNCTION,
};
const KEPT_SECRET = 'kept-webhook-secret';
const HEX_64 = /^[0-9a-f]{64}$/;
const NO_CHAT = { chat: false };

describe('TelegramSetup', () => {
  let telegram: MockProxy<TelegramClient>;
  let secrets: MockProxy<SecretsProvider>;
  let lambda: MockProxy<LambdaInvoker>;
  let setup: TelegramSetup;
  let print: ReturnType<typeof vi.fn<(line: string) => void>>;

  beforeEach(() => {
    telegram = mock<TelegramClient>();
    secrets = mock<SecretsProvider>();
    lambda = mock<LambdaInvoker>();
    print = vi.fn<(line: string) => void>();
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(SecretsProvider).toInstance(secrets);
    container.bind(LambdaInvoker).toInstance(lambda);
    container.bind(TelegramSetup).toSelf();
    setup = container.get<TelegramSetup>(TelegramSetup);
  });

  it('keeps an existing webhook secret, sets the webhook, removes the default menu and asks the fast lane for the chat menu', async () => {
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
      'deleteMyCommands',
      { scope: { type: 'default' } },
      NO_CHAT
    );
    expect(telegram.call).toHaveBeenNthCalledWith(3, 'getWebhookInfo', {}, NO_CHAT);
    expect(telegram.call).toHaveBeenCalledTimes(3);
    expect(lambda.invokeAsync).toHaveBeenCalledExactlyOnceWith(
      FAST_LANE_FUNCTION,
      FAST_LANE.REFRESH_MENU_EVENT
    );
    expect(lambda.invoke).not.toHaveBeenCalled();
    expect(print.mock.calls.map(([line]) => line)).toEqual([
      'webhook secret: already set',
      'webhook: set',
      'default command menu: removed (the chat menu follows the chat language)',
      'webhook info: url matches=true, pending=0, last error=none',
      'chat menu: the fast lane sets it if it changed',
    ]);
  });

  it('no fast lane named (a run by hand without FAST_LANE_FUNCTION): nothing invoked, said so', async () => {
    secrets.get.mockResolvedValue(JSON.stringify({ telegram_webhook_secret: KEPT_SECRET }));
    telegram.call.mockResolvedValue({});

    await setup.run({ ...TARGET, fastLaneFunction: undefined }, print);

    expect(lambda.invokeAsync).not.toHaveBeenCalled();
    expect(print).toHaveBeenLastCalledWith('chat menu: no fast lane named, set at its next start');
  });

  it('a failed invoke fails the setup (after the webhook is set)', async () => {
    secrets.get.mockResolvedValue(JSON.stringify({ telegram_webhook_secret: KEPT_SECRET }));
    telegram.call.mockResolvedValue({});
    lambda.invokeAsync.mockRejectedValueOnce(new Error('Lambda p-prod-fast-lane: AccessDenied'));

    await expect(setup.run(TARGET, print)).rejects.toThrow('AccessDenied');
    expect(print).toHaveBeenCalledWith('webhook: set');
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
    expect(lambda.invokeAsync).not.toHaveBeenCalled();
  });
});
