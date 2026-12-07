import { inject, injectable } from '../../../di/decorators';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { ChatMenu } from '../../../services/chat/ChatMenu';

/**
 * Keeps the owner chat's command menu current: `/language` sets it (ChatMenu), but a command a release adds (or
 * `/simlimit` in the template's own stack) would not show until the owner runs `/language` again. Once per sandbox (a
 * cold start) the fast lane compares the menu it would set (the chat language's, this version's commands) with the one
 * set last (recorded by ChatMenu, either lane) and sets it when they differ. Always, not only once a chat language was
 * chosen: the chat language is English by default, and there is no default menu (setup-telegram removes it). After a
 * deploy telegram-setup also asks for the check at once (`refresh_menu`), so the new menu shows without an owner message.
 */
@injectable()
export class FastLaneChatMenu {
  private readonly logger: Logger;
  private checked = false;

  constructor(
    @inject(ChatMenu) private readonly menu: ChatMenu,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneChatMenu');
  }

  /**
   * The chat menu set when it is not the one set last (once per sandbox: a failure is not retried before the next cold
   * start). Throws on a failure (the caller runs it best effort).
   */
  public async ensureCurrent(): Promise<void> {
    if (this.checked) return;
    await this.refresh();
  }

  /**
   * The same check now, whether or not this sandbox checked already (`refresh_menu`: telegram-setup after a deploy);
   * true when the menu was set. Throws on a failure (the caller runs it best effort).
   */
  public async refresh(): Promise<boolean> {
    this.checked = true;
    const language = this.i18n.current;
    if (await this.menu.isCurrent(language)) return false;
    await this.menu.set(language);
    this.logger.info(`chat menu set (${language}): it was not the current one`);
    return true;
  }
}
