import { inject, injectable } from '../di/decorators';
import { FAILURES } from '../constants/failures';
import { LANGUAGES, type Language } from '../constants/i18n';
import { languageCodes, languageLabel, languageName, validLanguage } from '../i18n/languages';
import { BestEffort } from '../core/BestEffort';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { ChatMenu } from '../services/chat/ChatMenu';
import type { InlineKeyboard } from '../types/telegram';
import { inRows } from '../utils/telegram/Buttons';
import { callbackData, escapeHtml } from '../utils/telegram/TelegramFormat';

/** Callback data kind of the /language buttons (`lang:<code>`). */
export const LANGUAGE_CALLBACK = 'lang';
const ERROR_SHOWN_MAX = 200;
/** The language buttons per row (as many rows as the registry needs). */
const LANGUAGES_PER_ROW = 2;

/**
 * `/language` in both lanes, answered without a Claude turn: a button per language of the registry
 * (constants/i18n.ts; its flag and own name, LANGUAGES_PER_ROW to a row) or `/language <code | name>`. The choice is
 * kept in state/settings.json `shared.language` by the lane (`persist`, set by the lane's root: the fast lane writes
 * the file and tells a running worker, the worker mirrors its meta.json), then the chat speaks it at once and the owner
 * chat's command menu is set in it (ChatMenu, best effort: a failed menu update does not undo the change).
 */
@injectable()
export class LanguageCommand {
  private readonly logger: Logger;
  /** Saves the choice (set by the lane's root); a failure is told to the owner and changes nothing. */
  public persist: (language: Language) => Promise<void> = async () => undefined;
  /**
   * Once the chat speaks the new language (set by the lane's root): the pinned status redrawn in it at once, so it
   * does not keep the old language until the next message.
   */
  public onChanged: () => void = () => undefined;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(Translator) private readonly i18n: Translator,
    @inject(ChatMenu) private readonly menu: ChatMenu,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('LanguageCommand');
  }

  /** The menu: the language now and a button per language (✅ on the current one). */
  public view(): { html: string; keyboard: InlineKeyboard } {
    const current = this.i18n.current;
    return {
      html: this.i18n.t('language.menu', {
        language: escapeHtml(languageName(current)),
        codes: escapeHtml(languageCodes()),
      }),
      keyboard: {
        inline_keyboard: inRows(
          LANGUAGES.map((language) => ({
            text: `${language === current ? '✅ ' : ''}${languageLabel(language)}`,
            callback_data: callbackData(LANGUAGE_CALLBACK, language),
          })),
          LANGUAGES_PER_ROW
        ),
      },
    };
  }

  /** `/language` [a language's code or name]. */
  public async command(argument: string): Promise<void> {
    const value = argument.trim();
    if (!value) {
      const { html, keyboard } = this.view();
      await this.chat.sayHtml(html, keyboard);
      return;
    }
    const language = validLanguage(value);
    if (!language) {
      await this.chat.say(this.i18n.t('language.usage', { codes: languageCodes() }));
      return;
    }
    if (await this.change(language))
      await this.chat.say(this.i18n.t('language.changed', { language: languageName(language) }));
  }

  /** A /language button (`lang:<code>`): the language changed, the menu redrawn in it. */
  public async onButton(messageId: number, id: string): Promise<void> {
    const language = validLanguage(id);
    if (language) await this.change(language);
    const { html, keyboard } = this.view();
    await this.chat.editHtml(messageId, html, keyboard);
  }

  /** Save the language, then speak it; false (and a line to the owner) when it could not be saved. */
  private async change(language: Language): Promise<boolean> {
    try {
      await this.persist(language);
    } catch (error) {
      this.logger.warn('language not saved', { error, language });
      await this.chat.say(
        this.i18n.t('language.notSaved', {
          error: String((error as Error)?.message ?? error).slice(0, ERROR_SHOWN_MAX),
        })
      );
      return false;
    }
    this.i18n.setLanguage(language);
    this.logger.info(`chat language: ${language}`);
    this.onChanged();
    await this.bestEffort.run(
      {
        reason: 'command menu in the chat language',
        service: FAILURES.TELEGRAM_SERVICE,
        operation: 'setMyCommands',
      },
      () => this.menu.set(language)
    );
    return true;
  }
}
