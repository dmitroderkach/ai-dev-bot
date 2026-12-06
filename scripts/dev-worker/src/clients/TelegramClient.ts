import { inject, injectable } from '../di/decorators';
import { TELEGRAM } from '../constants/telegram';
import { Config } from '../core/Config';
import { HttpClient } from '../core/HttpClient';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { HttpError } from '../errors/HttpError';
import { TelegramApiError } from '../errors/TelegramApiError';
import { Translator } from '../i18n/Translator';
import type {
  CallOptions,
  DownloadedFile,
  InlineKeyboard,
  SendOptions,
  TelegramEnvelope,
  TelegramFile,
  TelegramMessage,
  UploadFile,
} from '../types/telegram';
import { htmlToText, splitMessage } from '../utils/TelegramText';
import { wellFormed } from '../utils/TextClip';

/**
 * The only place that talks to the Telegram Bot API (plan: "Target: entities"). Retries come from HttpClient
 * (network, timeouts, 5xx, 429 with retry_after); after the last attempt every method throws TelegramApiError, so a
 * failed send is never silent: the caller decides whether it is critical (the boundary reports it) or best effort
 * (BestEffort). Two Telegram answers are handled here: a refused HTML markup falls back to plain text, and an edit that
 * changes nothing ("message is not modified") is not a failure.
 *
 * Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (the owner's chat).
 */
@injectable()
export class TelegramClient {
  private readonly logger: Logger;
  private readonly token: string;
  private readonly chatId: string;

  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('TelegramClient');
    this.token = config.required('TELEGRAM_BOT_TOKEN');
    this.chatId = config.string('TELEGRAM_CHAT_ID', '');
  }

  /** The owner's chat id (TELEGRAM_CHAT_ID). */
  public get chat(): string {
    return this.chatId;
  }

  /**
   * One Bot API method with a JSON body (chat_id and no link previews added unless `chat: false`); resolves with its
   * result, throws TelegramApiError after the last attempt or on a refusal (4xx other than 429).
   */
  public async call<T>(
    method: string,
    body: Record<string, unknown> = {},
    options: CallOptions = {}
  ): Promise<T> {
    const payload =
      options.chat === false
        ? body
        : { chat_id: this.chatId, disable_web_page_preview: true, ...body };
    return this.request<T>(
      method,
      // Never half a character: Telegram refuses the whole call ("strings must be encoded in UTF-8")
      JSON.stringify(payload, (_key, value: unknown) =>
        typeof value === 'string' ? wellFormed(value) : value
      ),
      {
        'Content-Type': 'application/json',
      },
      options.timeoutMs ?? TELEGRAM.CALL_TIMEOUT_MS
    );
  }

  /** Send a text, split to Telegram's limit; returns the last message sent. */
  public async send(text: string, options: SendOptions = {}): Promise<TelegramMessage> {
    let last: TelegramMessage | undefined;
    const chunks = splitMessage(text || this.i18n.t('chat.emptyAnswer'));
    for (const [index, chunk] of chunks.entries()) {
      last = await this.call<TelegramMessage>('sendMessage', {
        text: chunk,
        ...(options.silent ? { disable_notification: true } : {}),
        // Buttons belong to the last part
        ...(options.replyMarkup && index === chunks.length - 1
          ? { reply_markup: options.replyMarkup }
          : {}),
      });
    }
    return last as TelegramMessage;
  }

  /** Send an HTML message (with buttons); plain text when Telegram cannot parse the markup. */
  public async sendHtml(
    html: string,
    replyMarkup?: InlineKeyboard,
    options: SendOptions = {}
  ): Promise<TelegramMessage> {
    const extra = {
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      ...(options.silent ? { disable_notification: true } : {}),
    };
    try {
      return await this.call<TelegramMessage>('sendMessage', {
        text: html,
        parse_mode: 'HTML',
        ...extra,
      });
    } catch (error) {
      if (!isRefusal(error)) throw error;
      this.logger.warn('HTML refused, sending plain text', { error });
      return this.call<TelegramMessage>('sendMessage', {
        text: htmlToText(html).slice(0, TELEGRAM.MAX_LENGTH),
        ...extra,
      });
    }
  }

  /** Replace a message's text. */
  public async edit(messageId: number, text: string): Promise<void> {
    await this.ignoringNotModified(() =>
      this.call('editMessageText', {
        message_id: messageId,
        text: text.slice(0, TELEGRAM.MAX_LENGTH),
      })
    );
  }

  /** Replace an HTML message's text and its buttons (none unless given); plain text when the markup is refused. */
  public async editHtml(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard
  ): Promise<void> {
    const body = { message_id: messageId, reply_markup: replyMarkup ?? { inline_keyboard: [] } };
    await this.ignoringNotModified(async () => {
      try {
        await this.call('editMessageText', { ...body, text: html, parse_mode: 'HTML' });
      } catch (error) {
        if (!isRefusal(error) || isNotModified(error)) throw error;
        this.logger.warn('HTML refused, editing to plain text', { error });
        await this.call('editMessageText', {
          ...body,
          text: htmlToText(html).slice(0, TELEGRAM.MAX_LENGTH),
        });
      }
    });
  }

  /** Replace a message's buttons (none unless given). */
  public async editButtons(messageId: number, replyMarkup?: InlineKeyboard): Promise<void> {
    await this.ignoringNotModified(() =>
      this.call('editMessageReplyMarkup', {
        message_id: messageId,
        reply_markup: replyMarkup ?? { inline_keyboard: [] },
      })
    );
  }

  public async delete(messageId: number): Promise<void> {
    await this.call('deleteMessage', { message_id: messageId });
  }

  /** Pin a message (silently unless `notify`). */
  public async pin(messageId: number, notify = false): Promise<void> {
    await this.call('pinChatMessage', { message_id: messageId, disable_notification: !notify });
  }

  public async unpin(messageId: number): Promise<void> {
    await this.call('unpinChatMessage', { message_id: messageId });
  }

  /** Answer a button press (the spinner on the owner's button stops; `text` shows as a toast). */
  public async answerCallback(callbackQueryId: string, text?: string): Promise<void> {
    await this.call(
      'answerCallbackQuery',
      { callback_query_id: callbackQueryId, ...(text ? { text } : {}) },
      { chat: false }
    );
  }

  /** The "typing…" indicator (or another chat action). */
  public async chatAction(action = 'typing'): Promise<void> {
    await this.call('sendChatAction', { action });
  }

  /** A voice message (OGG/Opus); `replyTo`: the message it belongs to. Returns its message id. */
  public async sendVoice(audio: Uint8Array, caption?: string, replyTo?: number): Promise<number> {
    const form = new FormData();
    form.append('chat_id', this.chatId);
    if (caption) form.append('caption', caption);
    if (replyTo) {
      form.append(
        'reply_parameters',
        JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true })
      );
    }
    form.append('voice', new Blob([audio], { type: 'audio/ogg' }), 'voice.ogg');
    const message = await this.request<TelegramMessage>(
      'sendVoice',
      form,
      {},
      TELEGRAM.UPLOAD_TIMEOUT_MS
    );
    return message.message_id;
  }

  /** Upload a file: an image up to 10 MB as a photo (viewable inline), anything else as a document. */
  public async sendFile(file: UploadFile): Promise<TelegramMessage> {
    const asPhoto =
      TELEGRAM.PHOTO_EXTENSIONS.test(file.name) && file.content.length <= TELEGRAM.PHOTO_MAX_BYTES;
    return asPhoto
      ? this.upload('sendPhoto', 'photo', file)
      : this.upload('sendDocument', 'document', file);
  }

  public async sendDocument(file: UploadFile): Promise<TelegramMessage> {
    return this.upload('sendDocument', 'document', file);
  }

  /** Download a file the owner sent (getFile, up to 20 MB). */
  public async download(fileId: string): Promise<DownloadedFile> {
    const file = await this.call<TelegramFile>('getFile', { file_id: fileId }, { chat: false });
    if (!file?.file_path) {
      throw new TelegramApiError('Telegram gave no file path (larger than 20 MB?)', 'getFile', 1);
    }
    try {
      const response = await this.http.request({
        url: `${TELEGRAM.API_BASE}/file/bot${this.token}/${file.file_path}`,
        timeoutMs: TELEGRAM.DOWNLOAD_TIMEOUT_MS,
        service: 'Telegram',
        operation: 'downloadFile',
        binary: true,
      });
      return { filePath: file.file_path, content: response.bytes ?? new Uint8Array() };
    } catch (error) {
      throw this.wrap('downloadFile', error);
    }
  }

  private async upload(method: string, field: string, file: UploadFile): Promise<TelegramMessage> {
    const form = new FormData();
    form.append('chat_id', this.chatId);
    form.append('caption', file.caption ?? file.name);
    form.append(field, new Blob([file.content]), file.name);
    return this.request<TelegramMessage>(method, form, {}, TELEGRAM.UPLOAD_TIMEOUT_MS);
  }

  private async request<T>(
    method: string,
    body: string | FormData,
    headers: Record<string, string>,
    timeoutMs: number
  ): Promise<T> {
    let envelope: TelegramEnvelope<T>;
    try {
      const response = await this.http.request({
        method: 'POST',
        url: `${TELEGRAM.API_BASE}/bot${this.token}/${method}`,
        headers,
        body,
        timeoutMs,
        service: 'Telegram',
        operation: method,
      });
      envelope = response.json<TelegramEnvelope<T>>();
    } catch (error) {
      throw this.wrap(method, error);
    }
    if (!envelope.ok) {
      throw new TelegramApiError(
        `Telegram ${method}: ${envelope.description ?? 'not ok'}`,
        method,
        1
      );
    }
    return envelope.result as T;
  }

  /** TelegramApiError with Telegram's own description when the answer carried one (never the token). */
  private wrap(method: string, error: unknown): TelegramApiError {
    if (error instanceof TelegramApiError) return error;
    const attempts = (error as { attempts?: number })?.attempts ?? 1;
    let detail = error instanceof Error ? error.message : String(error);
    if (error instanceof HttpError) {
      detail = `HTTP ${error.status}`;
      try {
        const parsed = JSON.parse(error.body) as TelegramEnvelope<unknown>;
        if (parsed.description) detail = `${error.status} ${parsed.description}`;
      } catch {
        // Not JSON (a proxy's page): the status says it
        detail = `HTTP ${error.status}`;
      }
    }
    return new TelegramApiError(
      `Telegram ${method}: ${detail.replaceAll(this.token, '<token>')}`,
      method,
      attempts,
      error
    );
  }

  private async ignoringNotModified(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      if (!isNotModified(error)) throw error;
    }
  }
}

/** Telegram refused the request itself (a 4xx other than 429): a retry will not help, a fallback might. */
function isRefusal(error: unknown): boolean {
  const cause = (error as { cause?: unknown })?.cause;
  return (
    cause instanceof HttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 429
  );
}

function isNotModified(error: unknown): boolean {
  return error instanceof TelegramApiError && error.message.includes(TELEGRAM.NOT_MODIFIED);
}
