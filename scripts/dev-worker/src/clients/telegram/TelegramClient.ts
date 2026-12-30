import { inject, injectable } from '../../di/decorators';
import { TELEGRAM } from '../../constants/telegram';
import { Config } from '../../core/Config';
import { HttpClient, retryAfterMs } from '../../core/HttpClient';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { TelegramGate } from '../../core/TelegramGate';
import { HttpError } from '../../errors/HttpError';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { TelegramRateLimitError } from '../../errors/TelegramRateLimitError';
import { Translator } from '../../i18n/Translator';
import type { HttpResponse } from '../../types/http';
import type { RichBlock } from '../../types/richMessage';
import type {
  CallOptions,
  DownloadedFile,
  EditOptions,
  InlineKeyboard,
  SendOptions,
  TelegramEnvelope,
  TelegramFile,
  TelegramMessage,
  UploadFile,
} from '../../types/telegram';
import { telegramRefused, telegramUnavailable } from '../../utils/telegram/TelegramErrors';
import { htmlToText, splitMessage } from '../../utils/telegram/TelegramText';
import { wellFormed } from '../../utils/telegram/TextClip';

const MS_PER_SECOND = 1000;

/**
 * The only place that talks to the Telegram Bot API (plan: "Target: entities"). Retries of network errors, timeouts
 * and 5xx come from HttpClient; after the last attempt every method throws TelegramApiError, so a failed send is never
 * silent: the caller decides whether it is critical (the boundary reports it) or best effort (BestEffort). Two
 * Telegram answers are handled here: a refused HTML markup falls back to plain text, and an edit that changes nothing
 * ("message is not modified") is not a failure.
 *
 * Flood control (429, `parameters.retry_after`): TelegramGate keeps "Telegram asked to wait until T" for every call of
 * the process. A call waits it out (at most RATE_LIMIT_MAX_WAIT_MS, never past the lane's deadline) and goes again;
 * a longer wait fails it (TelegramRateLimitError). A redraw (`{ redraw: true }`: an edit that only shows the newest
 * state, the typing indicator) never waits: it is skipped (false) while Telegram asks to wait, and the next redraw
 * carries the newest text. The gate also hears every answer and every call that failed because Telegram was
 * unavailable (TelegramOutage tells the owner once it answers again).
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
    @inject(TelegramGate) private readonly gate: TelegramGate,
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
      options.timeoutMs ?? TELEGRAM.CALL_TIMEOUT_MS,
      options
    );
  }

  /**
   * Run `action` (its calls with `{ redraw, stillWanted }`): true when Telegram took it; a redraw is false when it was
   * skipped because Telegram asks to wait (flood control) or given up because it is no longer wanted. Any other
   * failure throws.
   */
  private async drawn(
    { redraw = false, stillWanted }: EditOptions,
    action: () => Promise<unknown>
  ): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (error) {
      if (redraw && (error instanceof TelegramRateLimitError || stillWanted?.() === false))
        return false;
      throw error;
    }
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
      if (!telegramRefused(error)) throw error;
      this.logger.warn('HTML refused, sending plain text', { error });
      return this.call<TelegramMessage>('sendMessage', {
        text: htmlToText(html).slice(0, TELEGRAM.MAX_LENGTH),
        ...extra,
      });
    }
  }

  /**
   * Replace a message's text. `redraw`: it only shows the newest state, so it is skipped (false) while Telegram asks to
   * wait, and its retries stop (false) once `stillWanted` says no; true once the message shows the text. The message
   * keeps its buttons only when `replyMarkup` names them again.
   */
  public async edit(messageId: number, text: string, options: EditOptions = {}): Promise<boolean> {
    return this.drawn(options, () =>
      this.ignoringNotModified(() =>
        this.call(
          'editMessageText',
          {
            message_id: messageId,
            text: text.slice(0, TELEGRAM.MAX_LENGTH),
            ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
          },
          options
        )
      )
    );
  }

  /**
   * Replace an HTML message's text and its buttons (none unless given); plain text when the markup is refused.
   * `redraw` and `stillWanted` as in `edit`.
   */
  public async editHtml(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard,
    options: EditOptions = {}
  ): Promise<boolean> {
    const body = { message_id: messageId, reply_markup: replyMarkup ?? { inline_keyboard: [] } };
    return this.drawn(options, () =>
      this.ignoringNotModified(async () => {
        try {
          await this.call('editMessageText', { ...body, text: html, parse_mode: 'HTML' }, options);
        } catch (error) {
          if (!telegramRefused(error) || isNotModified(error)) throw error;
          this.logger.warn('HTML refused, editing to plain text', { error });
          await this.call(
            'editMessageText',
            { ...body, text: htmlToText(html).slice(0, TELEGRAM.MAX_LENGTH) },
            options
          );
        }
      })
    );
  }

  /**
   * Send a rich message (https://core.telegram.org/bots/api#sendrichmessage), its texts shown as they are. Telegram may
   * refuse it (a 4xx: telegramRefused): the caller's fallback.
   */
  public async sendRich(blocks: RichBlock[]): Promise<TelegramMessage> {
    return this.call<TelegramMessage>(
      'sendRichMessage',
      { chat_id: this.chatId, rich_message: asWritten(blocks) },
      { chat: false }
    );
  }

  /**
   * Replace a message's content by a rich one (https://core.telegram.org/bots/api#editmessagetext, `rich_message`), its
   * texts shown as they are (no links, mentions or commands made of them), and its buttons (none unless given);
   * `redraw` and `stillWanted` as in `edit`. Telegram may refuse it (a 4xx: telegramRefused): the caller's fallback.
   */
  public async editRich(
    messageId: number,
    blocks: RichBlock[],
    replyMarkup?: InlineKeyboard,
    options: EditOptions = {}
  ): Promise<boolean> {
    return this.drawn(options, () =>
      this.ignoringNotModified(() =>
        this.call(
          'editMessageText',
          {
            chat_id: this.chatId,
            message_id: messageId,
            rich_message: asWritten(blocks),
            reply_markup: replyMarkup ?? { inline_keyboard: [] },
          },
          { ...options, chat: false }
        )
      )
    );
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

  /** The "typing…" indicator (or another chat action): a redraw, skipped (false) while Telegram asks to wait. */
  public async chatAction(action = 'typing'): Promise<boolean> {
    return this.drawn({ redraw: true }, () =>
      this.call('sendChatAction', { action }, { redraw: true })
    );
  }

  /** A voice message (OGG/Opus); `replyTo`: the message it belongs to. Returns its message id. */
  public async sendVoice(audio: Uint8Array, caption?: string, replyTo?: number): Promise<number> {
    const form = new FormData();
    form.append('chat_id', this.chatId);
    if (caption) form.append('caption', caption);
    if (replyTo) {
      form.append('reply_parameters', JSON.stringify(replyParameters(replyTo)));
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
      throw this.failed(this.wrap('downloadFile', error));
    }
  }

  private async upload(method: string, field: string, file: UploadFile): Promise<TelegramMessage> {
    const form = new FormData();
    form.append('chat_id', this.chatId);
    form.append('caption', file.caption ?? file.name);
    // A bare file name as code: Telegram makes a link of one that looks like a domain (`video.zip`, `plan.md`)
    if (file.caption === undefined)
      form.append(
        'caption_entities',
        JSON.stringify([{ type: 'code', offset: 0, length: file.name.length }])
      );
    if (file.silent) form.append('disable_notification', 'true');
    if (file.replyTo)
      form.append('reply_parameters', JSON.stringify(replyParameters(file.replyTo)));
    form.append(field, new Blob([file.content]), file.name);
    return this.request<TelegramMessage>(method, form, {}, TELEGRAM.UPLOAD_TIMEOUT_MS);
  }

  /**
   * One Bot API call through the flood-control gate: Telegram's pause is waited out first (a redraw is skipped
   * instead); a 429 pauses every call of the process for its retry_after and the call goes again (at most
   * RATE_LIMIT_RETRIES answers 429 in all). A redraw's `stillWanted` stops its retries (HttpRequest.stillWanted).
   */
  private async request<T>(
    method: string,
    body: string | FormData,
    headers: Record<string, string>,
    timeoutMs: number,
    { redraw = false, stillWanted }: CallOptions = {}
  ): Promise<T> {
    for (let limited = 0; ; limited++) {
      await this.awaitGate(method, redraw, limited);
      let response: HttpResponse;
      try {
        response = await this.http.request({
          method: 'POST',
          url: `${TELEGRAM.API_BASE}/bot${this.token}/${method}`,
          headers,
          body,
          timeoutMs,
          service: 'Telegram',
          operation: method,
          // Flood control is this client's: its wait holds every call of the process (TelegramGate)
          acceptStatuses: [TELEGRAM.TOO_MANY_REQUESTS],
          ...(redraw && stillWanted ? { stillWanted } : {}),
        });
      } catch (error) {
        const failure = this.wrap(method, error);
        // A redraw given up because nobody wants it any more: one failed attempt, not an outage
        throw redraw && stillWanted?.() === false ? failure : this.failed(failure);
      }
      if (response.status === TELEGRAM.TOO_MANY_REQUESTS) {
        const waitMs = retryAfterMs(response) ?? TELEGRAM.RATE_LIMIT_DEFAULT_WAIT_MS;
        this.gate.pause(waitMs);
        this.logger.warn('Telegram asks to wait (flood control)', { method, waitMs, redraw });
        if (redraw) throw this.rateLimited(method, waitMs, limited + 1, response);
        if (limited + 1 >= TELEGRAM.RATE_LIMIT_RETRIES)
          throw this.failed(this.rateLimited(method, waitMs, limited + 1, response));
        continue;
      }
      this.gate.answered();
      return this.result<T>(method, response);
    }
  }

  /** The result of Telegram's answer; TelegramApiError when it is not `ok`. */
  private result<T>(method: string, response: HttpResponse): T {
    let envelope: TelegramEnvelope<T>;
    try {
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

  /**
   * Before a call: Telegram's pause waited out. A redraw is not worth a wait (skipped: TelegramRateLimitError), and a
   * pause longer than the call may wait fails it at once.
   */
  private async awaitGate(method: string, redraw: boolean, attempts: number): Promise<void> {
    const pausedMs = this.gate.pausedForMs();
    if (!pausedMs) return;
    if (redraw) throw this.rateLimited(method, pausedMs, attempts);
    if (!(await this.gate.waitOpen()))
      throw this.failed(this.rateLimited(method, pausedMs, attempts));
  }

  private rateLimited(
    method: string,
    waitMs: number,
    attempts: number,
    response?: HttpResponse
  ): TelegramRateLimitError {
    const status = TELEGRAM.TOO_MANY_REQUESTS;
    return new TelegramRateLimitError(
      `Telegram ${method}: ${status} Too Many Requests (retry after ${Math.ceil(waitMs / MS_PER_SECOND)} s)`,
      method,
      attempts,
      waitMs,
      response
        ? new HttpError(`Telegram ${method}: HTTP ${status}`, status, response.body, attempts)
        : undefined
    );
  }

  /** A call failed for good: when Telegram was unavailable, an outage is open (TelegramGate). */
  private failed(error: TelegramApiError): TelegramApiError {
    if (telegramUnavailable(error)) this.gate.failed();
    return error;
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

/** An InputRichMessage whose texts are shown as they are (no links, mentions or commands made of them). */
const asWritten = (blocks: RichBlock[]) => ({ blocks, skip_entity_detection: true });

/** A reply to a message, sent on its own when that one is gone. */
const replyParameters = (messageId: number) => ({
  message_id: messageId,
  allow_sending_without_reply: true,
});

function isNotModified(error: unknown): boolean {
  return error instanceof TelegramApiError && error.message.includes(TELEGRAM.NOT_MODIFIED);
}
