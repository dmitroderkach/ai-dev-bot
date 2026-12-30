import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramClient } from '../TelegramClient';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { HttpClient } from '../../../core/HttpClient';
import { TelegramGate } from '../../../core/TelegramGate';
import { HTTP } from '../../../constants/http';
import { TELEGRAM } from '../../../constants/telegram';
import type { Container } from '../../../di/container';
import { TelegramApiError } from '../../../errors/TelegramApiError';
import { TelegramRateLimitError } from '../../../errors/TelegramRateLimitError';
import { Translator } from '../../../i18n/Translator';
import { createTestContainer, stubFetch } from '../../../test-utils';
import type { MockProxy } from 'vitest-mock-extended';
import { telegramRefused } from '../../../utils/telegram/TelegramErrors';
import { createInstantClock } from '../../__tests__/__mocks__/clock.mock';

const TOKEN = 'bot-token-secret';
const CHAT = '42';
const START = 1_000_000;
const OK = 200;
const BAD_REQUEST = 400;
const UNAVAILABLE = 503;
const TOO_MANY = 429;
const MS_PER_SECOND = 1000;
/** Telegram's flood control: retry_after within what a call waits, and beyond it (seen live: 117-238 s). */
const RETRY_AFTER_SECONDS = 3;
const RETRY_AFTER_TOO_LONG_SECONDS = TELEGRAM.RATE_LIMIT_MAX_WAIT_MS / MS_PER_SECOND + 1;
const DEADLINE_MS = 1000;
const floodControl = (seconds: number) => ({
  status: TOO_MANY,
  body: JSON.stringify({
    ok: false,
    error_code: TOO_MANY,
    description: `Too Many Requests: retry after ${seconds}`,
    parameters: { retry_after: seconds },
  }),
});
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
  let clock: MockProxy<Clock>;
  let gate: TelegramGate;

  beforeEach(() => {
    container = createTestContainer();
    container
      .bind(Config)
      .toInstance(new Config({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT }));
    clock = createInstantClock(START);
    container.bind(Clock).toInstance(clock);
    container.bind(HttpClient).toSelf();
    container.bind(TelegramGate).toSelf();
    container.bind(TelegramClient).toSelf();
    telegram = container.get<TelegramClient>(TelegramClient);
    gate = container.get<TelegramGate>(TelegramGate);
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

  it('a redraw no longer wanted (its turn ended) is not retried: false, no outage', async () => {
    let wanted = true;
    clock.sleep.mockImplementation(async () => {
      wanted = false;
    });
    const spy = stubFetch([{ status: UNAVAILABLE }, ok(true)]);
    await expect(
      telegram.edit(MESSAGE_ID, 'step 4', { redraw: true, stillWanted: () => wanted })
    ).resolves.toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(gate.outageSince).toBeNull();
  });

  it('an edit that is not a redraw ignores stillWanted: it fails as usual after its retries', async () => {
    stubFetch(Array.from({ length: HTTP.ATTEMPTS }, () => ({ status: UNAVAILABLE })));
    await expect(
      telegram.edit(MESSAGE_ID, 'done', { stillWanted: () => false })
    ).rejects.toBeInstanceOf(TelegramApiError);
    expect(gate.outageSince).not.toBeNull();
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
    await expect(telegram.edit(MESSAGE_ID, 'same')).resolves.toBe(true);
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

  it('a bare file name goes as code, so Telegram makes no link of it; a caption goes as it is', async () => {
    const spy = stubFetch([ok({ message_id: 1 }), ok({ message_id: 2 })]);
    const name = 'video-проєкт.zip';
    const content = new Uint8Array([1]);
    await telegram.sendDocument({ name, content });
    await telegram.sendDocument({ name, content, caption: 'The steps' });
    const [bare, captioned] = spy.mock.calls.map(([, init]) => init?.body as FormData);
    expect(bare.get('caption')).toBe(name);
    expect(JSON.parse(String(bare.get('caption_entities')))).toEqual([
      { type: 'code', offset: 0, length: name.length },
    ]);
    expect(captioned.get('caption')).toBe('The steps');
    expect(captioned.has('caption_entities')).toBe(false);
  });

  it('a document sent silently, in reply to a message', async () => {
    const spy = stubFetch([ok({ message_id: 1 })]);
    const content = new Uint8Array([1]);
    await telegram.sendDocument({ name: 'a.txt', content, silent: true, replyTo: MESSAGE_ID });
    const form = spy.mock.calls[0][1]?.body as FormData;
    expect(form.get('disable_notification')).toBe('true');
    expect(JSON.parse(String(form.get('reply_parameters')))).toEqual({
      message_id: MESSAGE_ID,
      allow_sending_without_reply: true,
    });
  });

  describe('buttons of an edit', () => {
    it('named with replyMarkup only', async () => {
      const spy = stubFetch([ok(true), ok(true)]);
      const replyMarkup = { inline_keyboard: [[{ text: 'A', callback_data: 'a' }]] };
      await telegram.edit(MESSAGE_ID, 'step 1', { redraw: true, replyMarkup });
      await telegram.edit(MESSAGE_ID, 'step 2', { redraw: true });
      expect(sentBody(spy, 0).reply_markup).toEqual(replyMarkup);
      expect(sentBody(spy, 1)).not.toHaveProperty('reply_markup');
    });
  });

  describe('rich messages', () => {
    const blocks = [{ type: 'paragraph' as const, text: 'x' }];
    const keyboard = { inline_keyboard: [[{ text: 'A', callback_data: 'a' }]] };

    it('edited in, their texts as they are, the buttons replaced or removed; "not modified" is no failure', async () => {
      const spy = stubFetch([ok(true), refused('Bad Request: message is not modified: same')]);
      await expect(telegram.editRich(MESSAGE_ID, blocks, keyboard)).resolves.toBe(true);
      await expect(telegram.editRich(MESSAGE_ID, blocks)).resolves.toBe(true);
      expect(sentUrl(spy, 0)).toMatch(/\/editMessageText$/);
      expect(sentBody(spy, 0)).toEqual({
        chat_id: CHAT,
        message_id: MESSAGE_ID,
        rich_message: { blocks, skip_entity_detection: true },
        reply_markup: keyboard,
      });
      expect(sentBody(spy, 1).reply_markup).toEqual({ inline_keyboard: [] });
    });

    it('sent as a message of its own', async () => {
      const spy = stubFetch([ok({ message_id: MESSAGE_ID })]);
      await expect(telegram.sendRich(blocks)).resolves.toMatchObject({ message_id: MESSAGE_ID });
      expect(sentUrl(spy, 0)).toMatch(/\/sendRichMessage$/);
      expect(sentBody(spy, 0)).toEqual({
        chat_id: CHAT,
        rich_message: { blocks, skip_entity_detection: true },
      });
    });

    it('a refusal reaches the caller, recognizable', async () => {
      stubFetch([refused('Bad Request: RICH_MESSAGE_INVALID')]);
      const error = await telegram.editRich(MESSAGE_ID, blocks).catch((reason: unknown) => reason);
      expect(telegramRefused(error)).toBe(true);
      expect(telegramRefused(new Error('x'))).toBe(false);
    });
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

  describe('flood control (429, retry_after)', () => {
    it('a send waits retry_after and goes again: delivered once, the wait held for every call', async () => {
      const spy = stubFetch([floodControl(RETRY_AFTER_SECONDS), ok({ message_id: MESSAGE_ID })]);
      const message = await telegram.send('the answer');
      expect(message.message_id).toBe(MESSAGE_ID);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(clock.sleep).toHaveBeenCalledWith(RETRY_AFTER_SECONDS * MS_PER_SECOND);
      expect(gate.outageSince).toBeNull();
    });

    it('a wait longer than a call may take fails at once (no sleep): an outage is open', async () => {
      const spy = stubFetch([floodControl(RETRY_AFTER_TOO_LONG_SECONDS)]);
      const error = await telegram.send('the answer').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TelegramRateLimitError);
      expect((error as TelegramRateLimitError).retryAfterMs).toBe(
        RETRY_AFTER_TOO_LONG_SECONDS * MS_PER_SECOND
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(clock.sleep).not.toHaveBeenCalled();
      expect(gate.outageSince).not.toBeNull();
    });

    it("never waits past the lane's deadline", async () => {
      gate.setDeadline(START + DEADLINE_MS);
      gate.pause(RETRY_AFTER_SECONDS * MS_PER_SECOND);
      const spy = stubFetch([]);
      await expect(telegram.send('x')).rejects.toBeInstanceOf(TelegramRateLimitError);
      expect(spy).not.toHaveBeenCalled();
    });

    it('gives up after RATE_LIMIT_RETRIES answers 429 in a row', async () => {
      const spy = stubFetch(
        Array.from({ length: TELEGRAM.RATE_LIMIT_RETRIES }, () => floodControl(RETRY_AFTER_SECONDS))
      );
      await expect(telegram.send('x')).rejects.toBeInstanceOf(TelegramRateLimitError);
      expect(spy).toHaveBeenCalledTimes(TELEGRAM.RATE_LIMIT_RETRIES);
    });

    it('a redraw that gets 429 is skipped (false, no wait, no failure); the next send waits for the pause', async () => {
      const spy = stubFetch([floodControl(RETRY_AFTER_SECONDS), ok({ message_id: MESSAGE_ID })]);
      await expect(telegram.edit(MESSAGE_ID, 'step 2', { redraw: true })).resolves.toBe(false);
      expect(clock.sleep).not.toHaveBeenCalled();
      expect(gate.outageSince).toBeNull();
      await telegram.send('the answer');
      expect(clock.sleep).toHaveBeenCalledWith(RETRY_AFTER_SECONDS * MS_PER_SECOND);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('while Telegram asks to wait, redraws and the typing indicator are not sent at all', async () => {
      gate.pause(RETRY_AFTER_SECONDS * MS_PER_SECOND);
      const spy = stubFetch([]);
      await expect(telegram.edit(MESSAGE_ID, 'step 3', { redraw: true })).resolves.toBe(false);
      await expect(
        telegram.editHtml(MESSAGE_ID, '<b>list</b>', undefined, { redraw: true })
      ).resolves.toBe(false);
      await expect(
        telegram.editRich(MESSAGE_ID, [{ type: 'paragraph', text: 'x' }], undefined, {
          redraw: true,
        })
      ).resolves.toBe(false);
      await expect(telegram.chatAction()).resolves.toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('an edit that is not a redraw waits like a send', async () => {
      gate.pause(RETRY_AFTER_SECONDS * MS_PER_SECOND);
      stubFetch([ok(true)]);
      await expect(telegram.edit(MESSAGE_ID, 'done')).resolves.toBe(true);
      expect(clock.sleep).toHaveBeenCalledWith(RETRY_AFTER_SECONDS * MS_PER_SECOND);
    });
  });

  describe('outages', () => {
    it('a call that fails for good on 5xx opens an outage; the next answer ends it (the listeners hear)', async () => {
      const recovered = vi.fn();
      gate.onRecovered(recovered);
      stubFetch([
        ...Array.from({ length: HTTP.ATTEMPTS }, () => ({ status: UNAVAILABLE })),
        ok({ message_id: MESSAGE_ID }),
      ]);
      await expect(telegram.send('x')).rejects.toBeInstanceOf(TelegramApiError);
      expect(gate.outageSince).toBe(clock.now());
      expect(recovered).not.toHaveBeenCalled();
      await telegram.send('y');
      expect(gate.outageSince).toBeNull();
      expect(recovered).toHaveBeenCalledTimes(1);
    });

    it('a refusal is no outage (Telegram answered)', async () => {
      stubFetch([refused('Bad Request: chat not found')]);
      await expect(telegram.send('x')).rejects.toBeInstanceOf(TelegramApiError);
      expect(gate.outageSince).toBeNull();
    });
  });
});
