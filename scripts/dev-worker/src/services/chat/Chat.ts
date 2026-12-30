import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../di/decorators';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { Translator } from '../../i18n/Translator';
import { TELEGRAM } from '../../constants/telegram';
import type { RichBlock } from '../../types/richMessage';
import type {
  EditOptions,
  InlineKeyboard,
  TelegramMessage,
  UploadFile,
} from '../../types/telegram';

const MEGABYTE = 1048576;

/**
 * The owner's chat as both lanes use it (on TelegramClient): text split to Telegram's limit, HTML with buttons and its
 * plain-text fallback, edits, voice messages, files to the chat and files from it (downloaded into the lane's inbox).
 * A failed send throws (TelegramApiError): the caller decides whether it is critical (the boundary reports it) or best
 * effort. A lane can change every keyboard it sends (the fast lane prefixes its callbacks: FastLaneChat).
 *
 * Env: CHAT_INBOX_DIR (where downloaded files go).
 */
@injectable()
export class Chat {
  protected readonly logger: Logger;
  private readonly inboxDir: string;

  constructor(
    @inject(TelegramClient) protected readonly telegram: TelegramClient,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory,
    @inject(Translator) protected readonly i18n: Translator
  ) {
    this.logger = loggerFactory.create('Chat');
    this.inboxDir = config.string('CHAT_INBOX_DIR', '/tmp/inbox');
  }

  /** The owner's chat id. */
  public get chatId(): string {
    return this.telegram.chat;
  }

  /** Send text (split to Telegram's limit); `silent`: no sound or banner on the owner's phone. */
  public async say(
    text: string,
    { silent = false }: { silent?: boolean } = {}
  ): Promise<TelegramMessage> {
    return this.telegram.send(text, { silent });
  }

  /** Send an HTML message (with buttons); plain text if Telegram cannot parse the markup. */
  public async sayHtml(html: string, replyMarkup?: InlineKeyboard): Promise<TelegramMessage> {
    return this.telegram.sendHtml(html, this.keyboard(replyMarkup));
  }

  /**
   * Replace a message's text (clipped to Telegram's limit). `redraw`: it only shows the newest state, so it is skipped
   * (false) while Telegram asks to wait (flood control). Its buttons go unless `replyMarkup` names them.
   */
  public async edit(messageId: number, text: string, options: EditOptions = {}): Promise<boolean> {
    const { replyMarkup, ...rest } = options;
    return this.telegram.edit(
      messageId,
      text,
      replyMarkup ? { ...rest, replyMarkup: this.keyboard(replyMarkup) } : options
    );
  }

  /** Replace an HTML message's text (and its buttons: none unless given); `redraw` as in `edit`. */
  public async editHtml(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard,
    options: EditOptions = {}
  ): Promise<boolean> {
    return this.telegram.editHtml(messageId, html, this.keyboard(replyMarkup), options);
  }

  /** Send a rich message (TelegramClient.sendRich). Telegram may refuse it (telegramRefused). */
  public async sayRich(blocks: RichBlock[]): Promise<TelegramMessage> {
    return this.telegram.sendRich(blocks);
  }

  /**
   * Replace a message's content by a rich one (TelegramClient.editRich) and its buttons (none unless given); `redraw` as
   * in `edit`. Telegram may refuse it (telegramRefused).
   */
  public async editRich(
    messageId: number,
    blocks: RichBlock[],
    replyMarkup?: InlineKeyboard,
    options: EditOptions = {}
  ): Promise<boolean> {
    return this.telegram.editRich(messageId, blocks, this.keyboard(replyMarkup), options);
  }

  /** "typing…" in the chat (skipped while Telegram asks to wait). */
  public async typing(): Promise<void> {
    await this.telegram.chatAction('typing');
  }

  /** Replace a message's buttons (none unless given). */
  public async editButtons(messageId: number, replyMarkup?: InlineKeyboard): Promise<void> {
    await this.telegram.editButtons(messageId, this.keyboard(replyMarkup));
  }

  /** One Bot API method with a JSON body (the chat id added); its keyboard goes through the lane's change too. */
  public async call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    const markup = body.reply_markup as InlineKeyboard | undefined;
    return this.telegram.call<T>(
      method,
      markup ? { ...body, reply_markup: this.keyboard(markup) } : body
    );
  }

  /** A text too long for a few messages, as a document `name` with `caption`. */
  public async sendTextDocument(
    name: string,
    text: string,
    caption?: string,
    options: Pick<UploadFile, 'silent' | 'replyTo'> = {}
  ): Promise<TelegramMessage> {
    return this.telegram.sendDocument({ name, content: Buffer.from(text), caption, ...options });
  }

  /** Content made here (e.g. an archive) as a document `name`. */
  public async sendDocument(name: string, content: Uint8Array): Promise<TelegramMessage> {
    return this.telegram.sendDocument({ name, content });
  }

  /** A voice message; `replyTo`: the message it belongs to (e.g. its text answer). Returns its message id. */
  public async sendVoice(
    audio: Uint8Array,
    caption?: string,
    { replyTo }: { replyTo?: number | null } = {}
  ): Promise<number> {
    return this.telegram.sendVoice(audio, caption, replyTo ?? undefined);
  }

  /**
   * Upload a local file to the chat: images as photos (viewable inline), the rest and big images as documents. A file
   * that is not a plain file or too big for Telegram, and an upload Telegram refuses, are said in the chat instead.
   */
  public async sendFile(path: string): Promise<void> {
    const name = path.slice(path.lastIndexOf('/') + 1);
    let size: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) throw new Error('not a plain file');
      size = stat.size;
    } catch {
      await this.say(this.i18n.t('chat.fileNotPlain', { name }));
      return;
    }
    if (size > TELEGRAM.FILE_MAX_BYTES) {
      await this.say(this.i18n.t('chat.fileTooBig', { name, size: Math.round(size / MEGABYTE) }));
      return;
    }
    const content = await this.readFile(path);
    try {
      await this.telegram.sendFile({ name, content });
    } catch (error) {
      this.logger.warn(`sending ${name} failed`, { error });
      await this.say(
        this.i18n.t('chat.fileSendFailed', {
          name,
          error: (error as Error).message ?? this.i18n.t('chat.telegramError'),
        })
      );
    }
  }

  /** Download a file the owner sent (getFile, up to 20 MB) into the inbox; returns its local path. */
  public async download(fileId: string, name?: string): Promise<string> {
    const file = await this.telegram.download(fileId);
    mkdirSync(this.inboxDir, { recursive: true });
    const ext = file.filePath.includes('.')
      ? file.filePath.slice(file.filePath.lastIndexOf('.'))
      : '';
    const safeName = (name || `${Date.now()}${ext}`).replace(/[^\w.-]+/g, '_');
    const path = join(this.inboxDir, `${Date.now()}-${safeName}`);
    // A new file only (wx): never written through a symlink planted at the name
    writeFileSync(path, file.content, { flag: 'wx' });
    return path;
  }

  /** How a file to send is read (the worker reads Claude's files as Claude's user). */
  protected async readFile(path: string): Promise<Uint8Array> {
    return readFileSync(path);
  }

  /** The lane's change of every keyboard it sends (none by default). */
  protected keyboard(markup: InlineKeyboard | undefined): InlineKeyboard | undefined {
    return markup;
  }
}
