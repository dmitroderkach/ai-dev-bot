import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramClient } from '../TelegramClient';
import { Clock } from '../../core/Clock';
import { Config } from '../../core/Config';
import { HttpClient } from '../../core/HttpClient';
import { HTTP } from '../../constants/http';
import { TELEGRAM } from '../../constants/telegram';
import type { Container } from '../../di/container';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { Translator } from '../../i18n/Translator';
import { createTestContainer, stubFetch } from '../../test-utils';
import { createInstantClock } from './__mocks__/clock.mock';

const TOKEN = 'bot-token-secret';
const CHAT = '42';
const START = 1_000_000;
const OK = 200;
const BAD_REQUEST = 400;
const UNAVAILABLE = 503;
const MESSAGE_ID = 7;
const ok = (result: unknown) => ({ status: OK, body: JSON.stringify({ ok: true, result }) });
const refused = (description: string) => ({
  status: BAD_REQUEST,
  body: JSON.stringify({ ok: false, error_code: BAD_REQUEST, description }),
});
const sentBody = (spy: ReturnType<typeof stubFetch>, call: number) =>
  JSON.parse(String(spy.mock.calls[call][1]?.body)) as Record<string, unknown>;
const sentUrl = (spy: ReturnType<typeof stubFetch>, call: number) =>
  String(spy.mock.calls[call][0]);

describe('TelegramClient', () => {
  let telegram: TelegramClient;
  let container: Container;

  beforeEach(() => {
    container = createTestContainer();
    container
      .bind(Config)
      .toInstance(new Config({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT }));
    container.bind(Clock).toInstance(createInstantClock(START));
    container.bind(HttpClient).toSelf();
    container.bind(TelegramClient).toSelf();
    telegram = container.get<TelegramClient>(TelegramClient);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends to the owner chat without link previews', async () => {
    const spy = stubFetch([ok({ message_id: MESSAGE_ID })]);
    const message = await telegram.send('hello', { silent: true });
    expect(message.message_id).toBe(MESSAGE_ID);
    expect(sentUrl(spy, 0)).toBe(`${TELEGRAM.API_BASE}/bot${TOKEN}/sendMessage`);
    expect(sentBody(spy, 0)).toEqual({
      chat_id: CHAT,
      disable_web_page_preview: true,
      text: 'hello',
      disable_notification: true,
    });
  });

  it('never sends half a character (Telegram refuses the whole call)', async () => {
    const spy = stubFetch([ok({ message_id: MESSAGE_ID })]);
    // A status cut elsewhere in the middle of an emoji: its first half alone
    await telegram.edit(MESSAGE_ID, 'step: npm test \uD83D');
    const raw = String(spy.mock.calls[0][1]?.body);
    expect(raw).not.toMatch(/\\ud83d/i);
    expect(sentBody(spy, 0).text).toBe('step: npm test ');
  });

  it('splits a long text and puts the buttons on the last part', async () => {
    const spy = stubFetch([ok({ message_id: 1 }), ok({ message_id: 2 })]);
    const keyboard = { inline_keyboard: [[{ text: 'A', callback_data: 'a' }]] };
    await telegram.send('z'.repeat(TELEGRAM.MAX_LENGTH + 1), { replyMarkup: keyboard });
    expect(sentBody(spy, 0).reply_markup).toBeUndefined();
    expect(sentBody(spy, 1).reply_markup).toEqual(keyboard);
  });

  it('sends a placeholder for an empty text', async () => {
    const spy = stubFetch([ok({ message_id: 1 })]);
    await telegram.send('');
    expect(sentBody(spy, 0).text).toBe('(empty answer)');
  });

  it('sends the placeholder in the chat language', async () => {
    container.get<Translator>(Translator).setLanguage('uk');
    const spy = stubFetch([ok({ message_id: 1 })]);
    await telegram.send('');
    expect(sentBody(spy, 0).text).toBe('(порожня відповідь)');
  });

  it('retries a 5xx and then succeeds', async () => {
    const spy = stubFetch([{ status: UNAVAILABLE }, ok({ message_id: 1 })]);
    await telegram.send('x');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('throws TelegramApiError after the last attempt, without the token in the message', async () => {
    stubFetch(Array.from({ length: HTTP.ATTEMPTS }, () => ({ status: UNAVAILABLE })));
    const error = await telegram.send('x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect(error).toMatchObject({
      service: 'Telegram',
      operation: 'sendMessage',
      attempts: HTTP.ATTEMPTS,
    });
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  it('does not retry a refusal and carries Telegram description', async () => {
    const spy = stubFetch([refused('Bad Request: chat not found')]);
    const error = await telegram.send('x').catch((e: unknown) => e);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((error as Error).message).toContain('chat not found');
  });

  it('falls back to plain text when the HTML markup is refused', async () => {
    const spy = stubFetch([refused("Bad Request: can't parse entities"), ok({ message_id: 3 })]);
    const message = await telegram.sendHtml('<b>a &amp; b</b>');
    expect(message.message_id).toBe(3);
    expect(sentBody(spy, 0).parse_mode).toBe('HTML');
    expect(sentBody(spy, 1)).toMatchObject({ text: 'a & b' });
    expect(sentBody(spy, 1).parse_mode).toBeUndefined();
  });

  it('does not fall back when the failure is not a refusal', async () => {
    stubFetch(Array.from({ length: HTTP.ATTEMPTS }, () => ({ status: UNAVAILABLE })));
    await expect(telegram.sendHtml('<b>x</b>')).rejects.toBeInstanceOf(TelegramApiError);
  });

  it('treats an edit that changes nothing as done', async () => {
    stubFetch([refused('Bad Request: message is not modified')]);
    await expect(telegram.edit(MESSAGE_ID, 'same')).resolves.toBeUndefined();
  });

  it('removes the buttons of an HTML edit unless given', async () => {
    const spy = stubFetch([ok(true)]);
    await telegram.editHtml(MESSAGE_ID, '<i>done</i>');
    expect(sentBody(spy, 0)).toMatchObject({
      message_id: MESSAGE_ID,
      reply_markup: { inline_keyboard: [] },
    });
  });

  it('answers a button press without a chat id', async () => {
    const spy = stubFetch([ok(true)]);
    await telegram.answerCallback('cb-1', 'saved');
    expect(sentBody(spy, 0)).toEqual({ callback_query_id: 'cb-1', text: 'saved' });
  });

  it('downloads a file through getFile', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const spy = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/getFile')
        ? new Response(
            JSON.stringify({ ok: true, result: { file_id: 'f', file_path: 'voice/a.oga' } })
          )
        : new Response(bytes)
    );
    vi.stubGlobal('fetch', spy);
    const file = await telegram.download('f');
    expect(file.filePath).toBe('voice/a.oga');
    expect([...file.content]).toEqual([...bytes]);
    expect(String(spy.mock.calls[1][0])).toBe(`${TELEGRAM.API_BASE}/file/bot${TOKEN}/voice/a.oga`);
  });

  it('refuses a file Telegram gives no path for', async () => {
    stubFetch([ok({ file_id: 'f' })]);
    await expect(telegram.download('f')).rejects.toBeInstanceOf(TelegramApiError);
  });

  it('uploads an image as a photo and anything else as a document', async () => {
    const spy = stubFetch([ok({ message_id: 1 }), ok({ message_id: 2 })]);
    await telegram.sendFile({ name: 'shot.png', content: new Uint8Array([1]) });
    await telegram.sendFile({ name: 'log.txt', content: new Uint8Array([1]) });
    expect(sentUrl(spy, 0)).toMatch(/\/sendPhoto$/);
    expect(sentUrl(spy, 1)).toMatch(/\/sendDocument$/);
    const form = spy.mock.calls[0][1]?.body as FormData;
    expect(form.get('chat_id')).toBe(CHAT);
    expect(form.get('caption')).toBe('shot.png');
  });

  it('returns the message id of a voice message', async () => {
    const spy = stubFetch([ok({ message_id: MESSAGE_ID })]);
    await expect(telegram.sendVoice(new Uint8Array([1]), 'hi', 3)).resolves.toBe(MESSAGE_ID);
    const form = spy.mock.calls[0][1]?.body as FormData;
    expect(JSON.parse(String(form.get('reply_parameters')))).toEqual({
      message_id: 3,
      allow_sending_without_reply: true,
    });
  });
});
