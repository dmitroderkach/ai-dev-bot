import { randomBytes } from 'node:crypto';
import { inject, injectable } from '../di/decorators';
import { SecretsProvider } from '../clients/SecretsProvider';
import { TelegramClient } from '../clients/TelegramClient';
import { BOT_COMMANDS } from '../constants/botCommands';
import { DEFAULT_LANGUAGE, LANGUAGES, type Language } from '../constants/i18n';
import { menu as enMenu } from '../i18n/en/menu';
import { menu as ukMenu } from '../i18n/uk/menu';
import type { SectionOf } from '../i18n/types';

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
}

interface WebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_message?: string;
}

/** The menu section of each language's catalogue. */
const MENUS: Record<Language, SectionOf<typeof enMenu>> = { en: enMenu, uk: ukMenu };

/** The command menu in a chat language (its catalogue's `menu.<command>`). */
export function botCommands(language: Language): { command: string; description: string }[] {
  return BOT_COMMANDS.map(({ command }) => ({
    command,
    description: MENUS[language][`menu.${command}`],
  }));
}

/**
 * One-time Telegram setup of the on-call bot (docs/SETUP.md; cli/setup-telegram): the webhook secret is generated and
 * stored in the dev worker secret when it has none (never printed), the webhook points at dev-bot with that secret,
 * and the command menu is set (BOT_COMMANDS, the default in English; each other chat language's menu for the Telegram
 * users of that language, `language_code`). Safe to re-run: the secret is kept and the webhook set again. Each step
 * is critical: a failure stops the setup with the error.
 */
@injectable()
export class TelegramSetup {
  constructor(
    @inject(TelegramClient) private readonly telegram: TelegramClient,
    @inject(SecretsProvider) private readonly secrets: SecretsProvider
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
    await this.telegram.call('setMyCommands', { commands: BOT_COMMANDS }, { chat: false });
    for (const language of LANGUAGES.filter((code) => code !== DEFAULT_LANGUAGE))
      await this.telegram.call(
        'setMyCommands',
        { commands: botCommands(language), language_code: language },
        { chat: false }
      );
    print(`commands: ${BOT_COMMANDS.map(({ command }) => `/${command}`).join(', ')}`);
    const info = await this.telegram.call<WebhookInfo>('getWebhookInfo', {}, { chat: false });
    print(
      `webhook info: url matches=${info.url === target.webhookUrl}, pending=${info.pending_update_count}, last error=${info.last_error_message ?? 'none'}`
    );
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
