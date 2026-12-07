import { randomBytes } from 'node:crypto';
import { inject, injectable } from '../di/decorators';
import { SecretsProvider } from '../clients/aws/SecretsProvider';
import { LambdaInvoker } from '../clients/aws/LambdaInvoker';
import { TelegramClient } from '../clients/telegram/TelegramClient';
import { FAST_LANE } from '../constants/fastLane';

/** Random bytes of a generated webhook secret, hex-encoded (Telegram allows A-Z, a-z, 0-9, _ and -, 1–256 chars). */
const WEBHOOK_SECRET_BYTES = 32;
/** The updates dev-bot handles: messages, and the buttons of the worker's messages. */
const ALLOWED_UPDATES = ['message', 'callback_query'];
/** One connection at a time, so commands and messages arrive in order. */
const MAX_CONNECTIONS = 1;

/** What the setup works on. */
export interface TelegramSetupTarget {
  /** dev-bot's function URL (https://…). */
  webhookUrl: string;
  /** The dev worker secret that keeps the webhook secret (<project>-dev-worker). */
  devSecret: string;
  /** The fast lane function asked to refresh the owner chat's menu; empty: none asked (a run by hand without it). */
  fastLaneFunction?: string;
}

interface WebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_message?: string;
}

/**
 * One-time Telegram setup of the on-call bot (docs/SETUP.md; cli/setup-telegram): the webhook secret is generated and
 * stored in the dev worker secret when it has none (never printed), the webhook points at dev-bot with that secret,
 * and the bot's default command menu is removed (an earlier version set one in English; harmless when there is none):
 * the owner chat's menu is its own, chat-scoped, in the chat language (ChatMenu), and the fast lane sets it. So that a
 * deploy's menu shows without an owner message, the fast lane is then invoked asynchronously with
 * FAST_LANE.REFRESH_MENU_EVENT: it sets the chat menu when it is not the one set last (FastLaneChatMenu) and does
 * nothing else. Safe to re-run: the secret is kept and the webhook set again. Each step is critical: a failure stops
 * the setup with the error.
 */
@injectable()
export class TelegramSetup {
  constructor(
    @inject(TelegramClient) private readonly telegram: TelegramClient,
    @inject(SecretsProvider) private readonly secrets: SecretsProvider,
    @inject(LambdaInvoker) private readonly lambda: LambdaInvoker
  ) {}

  /** Run the setup; `print` gets one status line per step (they go to the owner's chat from CodeBuild). */
  public async run(target: TelegramSetupTarget, print: (line: string) => void): Promise<void> {
    const secret = await this.webhookSecret(target.devSecret, print);
    await this.telegram.call(
      'setWebhook',
      {
        url: target.webhookUrl,
        secret_token: secret,
        allowed_updates: ALLOWED_UPDATES,
        max_connections: MAX_CONNECTIONS,
        drop_pending_updates: true,
      },
      { chat: false }
    );
    print('webhook: set');
    await this.telegram.call('deleteMyCommands', { scope: { type: 'default' } }, { chat: false });
    print('default command menu: removed (the chat menu follows the chat language)');
    const info = await this.telegram.call<WebhookInfo>('getWebhookInfo', {}, { chat: false });
    print(
      `webhook info: url matches=${info.url === target.webhookUrl}, pending=${info.pending_update_count}, last error=${info.last_error_message ?? 'none'}`
    );
    if (!target.fastLaneFunction) {
      print('chat menu: no fast lane named, set at its next start');
      return;
    }
    await this.lambda.invokeAsync(target.fastLaneFunction, FAST_LANE.REFRESH_MENU_EVENT);
    print('chat menu: the fast lane sets it if it changed');
  }

  /** The webhook secret of the dev worker secret, generated and stored on the first run. */
  private async webhookSecret(devSecret: string, print: (line: string) => void): Promise<string> {
    const dev = JSON.parse(await this.secrets.get(devSecret)) as Record<string, unknown>;
    if (typeof dev.telegram_webhook_secret === 'string' && dev.telegram_webhook_secret) {
      print('webhook secret: already set');
      return dev.telegram_webhook_secret;
    }
    const secret = randomBytes(WEBHOOK_SECRET_BYTES).toString('hex');
    await this.secrets.put(devSecret, JSON.stringify({ ...dev, telegram_webhook_secret: secret }));
    print('webhook secret: generated and stored');
    return secret;
  }
}
