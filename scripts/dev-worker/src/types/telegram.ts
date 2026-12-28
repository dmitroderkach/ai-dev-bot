/** One button of an inline keyboard. */
export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

/** An inline keyboard (reply_markup) of a Telegram message. */
export interface InlineKeyboard {
  inline_keyboard: InlineButton[][];
}

/** The part of a Telegram Message the bot uses. */
export interface TelegramMessage {
  message_id: number;
  date?: number;
  text?: string;
}

/** A Telegram File (getFile). */
export interface TelegramFile {
  file_id: string;
  file_path?: string;
  file_size?: number;
}

/** The envelope of every Bot API answer. */
export interface TelegramEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

/** Options of a text message. */
export interface SendOptions {
  /** No sound or banner on the owner's phone. */
  silent?: boolean;
  replyMarkup?: InlineKeyboard;
}

/** A file to upload to the chat. */
export interface UploadFile {
  name: string;
  content: Uint8Array;
  caption?: string;
  /** No sound or banner on the owner's phone. */
  silent?: boolean;
  /** The message it belongs to (sent on its own when that one is gone). */
  replyTo?: number;
}

/** Options of a rich message: silent, a reply to `replyTo`, with buttons. */
export interface RichOptions {
  replyMarkup?: InlineKeyboard;
  replyTo?: number;
}

/** A file downloaded from the chat. */
export interface DownloadedFile {
  /** Telegram's path of the file (its extension tells the type). */
  filePath: string;
  content: Uint8Array;
}

/** Options of a call: `chat: false` for calls without a chat (setWebhook, setMyCommands, getMe). */
export interface CallOptions {
  chat?: boolean;
  timeoutMs?: number;
  /**
   * A redraw (it only shows the newest state: the pinned status, "⏳ Working…", a list redrawn): never waits for
   * Telegram's flood control, it is skipped instead (TelegramRateLimitError; the client's edit methods return false).
   */
  redraw?: boolean;
  /**
   * A redraw only: asked before each retry (HttpRequest.stillWanted); false skips the rest of it (the edit methods
   * return false), e.g. a turn's step once the turn ended (its final status must stay the last edit).
   */
  stillWanted?: () => boolean;
}

/**
 * Options of an edit: `redraw` and `stillWanted` as in CallOptions; `replyMarkup`: the message's buttons (Telegram drops
 * the ones it had when an edit names none).
 */
export interface EditOptions {
  replyMarkup?: InlineKeyboard;
  redraw?: boolean;
  stillWanted?: () => boolean;
}
