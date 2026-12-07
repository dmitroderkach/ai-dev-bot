import { inject, injectable } from '../../di/decorators';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { BOT_COMMANDS } from '../../constants/botCommands';
import type { Language } from '../../constants/i18n';
import { catalogueOf } from '../../i18n/catalogues';

/** One entry of a Telegram command menu. */
export interface MenuCommand {
  command: string;
  description: string;
}

/** The command menu in a chat language (its catalogue's `menu.<command>`). */
export function botCommands(language: Language): MenuCommand[] {
  return BOT_COMMANDS.map(({ command }) => ({
    command,
    description: catalogueOf(language)[`menu.${command}`] as string,
  }));
}

/**
 * The bot's command menu of the owner's chat (both lanes): set in the chat language (`/language`) with a chat-scoped
 * menu (`scope: chat`), so it follows the chat language and not the language of the owner's Telegram app. The
 * default menu (TelegramSetup, English) is only the fallback of a chat that never set one. A failed call throws
 * (TelegramApiError): the caller runs it best effort.
 */
@injectable()
export class ChatMenu {
  constructor(@inject(TelegramClient) private readonly telegram: TelegramClient) {}

  /** Set the owner chat's menu in `language`. */
  public async set(language: Language): Promise<void> {
    await this.telegram.call(
      'setMyCommands',
      { commands: botCommands(language), scope: { type: 'chat', chat_id: this.telegram.chat } },
      { chat: false }
    );
  }
}
