/** Ported from shared-chat.test.mjs (expectations unchanged): the chat pieces both lanes share. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Translator } from '../../../i18n/Translator';
import { TelegramClient } from '../../../clients/telegram/TelegramClient';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { TelegramGate } from '../../../core/TelegramGate';
import { Config } from '../../../core/Config';
import { TELEGRAM } from '../../../constants/telegram';
import {
  createMockLogger,
  createMockLoggerFactory,
  createTestContainer,
} from '../../../test-utils';
import type { TelegramMessage } from '../../../types/telegram';
import { htmlToText, splitMessage } from '../../../utils/telegram/TelegramText';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Chat } from '../Chat';
import { contextLines, IncomingAssembler } from '../IncomingAssembler';
import { Interactions, type PendingEntry } from '../Interactions';
import { OwnerTimeZone } from '../OwnerTimeZone';
import { PinnedStatus, type PinnedStatusSource } from '../PinnedStatus';
import { VoiceService } from '../../VoiceService';

const LIMIT = TELEGRAM.MAX_LENGTH;
const SHORT_BY = 10;
const OVER_BY = 5;
const STATUS_ID = 7;
const VOICE_MESSAGE_ID = 42;

/** One turn of the event loop (a question is sent before its wait starts). */
const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

describe('shared chat: text helpers', () => {
  it('splitMessage: one chunk under the limit, cuts at a line break over it', () => {
    expect(splitMessage('  short  ')).toEqual(['short']);
    const line = 'x'.repeat(LIMIT - SHORT_BY);
    const chunks = splitMessage(`${line}\n${line}`);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.length <= LIMIT)).toBe(true);
    expect(splitMessage('y'.repeat(LIMIT + OVER_BY)).map((c) => c.length)).toEqual([
      LIMIT,
      OVER_BY,
    ]);
  });

  it('htmlToText: tags dropped, entities decoded', () => {
    expect(htmlToText('<b>a &lt;b&gt; &amp; c</b>')).toBe('a <b> & c');
  });

  it('contextLines: a forward and a quoted reply', () => {
    expect(contextLines({ text: 'hi' })).toBe('');
    expect(contextLines({ forwarded_from: 'Alice' })).toBe(
      '[The owner forwarded this message from Alice.]'
    );
    const lines = contextLines({
      reply_to: { from_bot: true, text: 'one\ntwo', quote: 'two', attachments: ['photo'], date: 0 },
    });
    expect(lines).toMatch(/reply to an earlier message from the bot/);
    expect(lines).toMatch(/\(it had: photo\)/);
    expect(lines).toMatch(/> one\n> two/);
    expect(lines).toMatch(/The owner quoted this part of it: "two"/);
  });

  it('contextLines: a message handed over by the fast lane is marked as such', () => {
    expect(contextLines({ handover: true, text: 'x' })).toMatch(/Handed over by the fast lane/);
    expect(contextLines({ text: 'x' })).toBe('');
  });
});

describe('shared chat: interactions', () => {
  let chat: MockProxy<Chat>;
  let interactions: Interactions;
  let edits: { messageId: number; html: string }[];
  let nextId: number;

  beforeEach(() => {
    chat = mock<Chat>();
    edits = [];
    nextId = 1;
    chat.sayHtml.mockImplementation(async () => ({ message_id: nextId++ }) as TelegramMessage);
    chat.editHtml.mockImplementation(async (messageId, html) => {
      edits.push({ messageId, html });
      return true;
    });
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(Interactions).toSelf();
    interactions = container.get<Interactions>(Interactions);
  });

  it('a question answered by a button, the message edited with the answer', async () => {
    let waiting = 0;
    interactions.onWaiting = () => waiting++;
    const question = { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] };
    const result = interactions.askQuestions({ questions: [question] });
    await tick();
    expect(waiting).toBe(1);
    const entry = interactions.getTextTarget() as PendingEntry;
    expect(entry.kind).toBe('q');
    await interactions.onQuestionButton(entry, 'x.1');
    expect(await result).toEqual({
      behavior: 'allow',
      updatedInput: { questions: [question], answers: { 'Which?': 'B' } },
    });
    expect(edits.at(-1)?.html).toMatch(/✅ <b>B<\/b>/);
    expect(interactions.getTextTarget()).toBeNull();
  });

  it("a permission prompt answered with text is a denial with the owner's words", async () => {
    const result = interactions.askPermission('Bash', { command: 'ls' }, {});
    await tick();
    expect(interactions.answersPending({ attachments: [{ kind: 'photo', file_id: 'p' }] })).toBe(
      false
    );
    expect(interactions.answersPending({ text: 'no' })).toBe(true);
    interactions.answerText('do it later');
    const outcome = await result;
    expect(outcome).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/do it later/),
    });
  });

  it('abortAll gives up everything waiting', async () => {
    const result = interactions.askPermission('Bash', { command: 'ls' }, {});
    await tick();
    interactions.abortAll();
    expect((await result).behavior).toBe('deny');
    expect(interactions.getTextTarget()).toBeNull();
  });
});

describe('shared chat: files', () => {
  let telegram: MockProxy<TelegramClient>;
  let chat: Chat;
  let translator: Translator;
  let dir: string;

  beforeEach(() => {
    telegram = mock<TelegramClient>();
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(Config).toInstance(new Config({}));
    container.bind(Chat).toSelf();
    chat = container.get(Chat);
    translator = container.get(Translator);
    dir = mkdtempSync(join(tmpdir(), 'shared-chat-'));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a path that is no plain file is said, not sent; in the chat language', async () => {
    await chat.sendFile(dir);
    const name = dir.slice(dir.lastIndexOf('/') + 1);
    expect(telegram.send).toHaveBeenLastCalledWith(
      `⚠️ ${name}: not a plain file (a link or a device), not sending it`,
      expect.anything()
    );
    translator.setLanguage('uk');
    await chat.sendFile(dir);
    expect(telegram.send).toHaveBeenLastCalledWith(
      `⚠️ ${name}: не звичайний файл (посилання чи пристрій), не надсилаю`,
      expect.anything()
    );
    expect(telegram.sendFile).not.toHaveBeenCalled();
  });

  it('an upload Telegram refuses is said in the chat', async () => {
    const path = join(dir, 'report.txt');
    writeFileSync(path, 'x');
    telegram.sendFile.mockRejectedValue(new Error('Bad Request: file is empty'));
    await chat.sendFile(path);
    expect(telegram.send).toHaveBeenLastCalledWith(
      '⚠️ Could not send report.txt: Bad Request: file is empty',
      expect.anything()
    );
  });
});

describe('shared chat: pinned status', () => {
  it('sends and pins once, then edits; an unchanged body is not sent again', async () => {
    const calls: string[] = [];
    const telegram = mock<TelegramClient>();
    telegram.send.mockImplementation(async () => {
      calls.push('sendMessage');
      return { message_id: STATUS_ID } as TelegramMessage;
    });
    telegram.pin.mockImplementation(async () => {
      calls.push('pinChatMessage');
    });
    telegram.edit.mockImplementation(async () => {
      calls.push('editMessageText');
      return true;
    });
    const zone = mock<OwnerTimeZone>();
    zone.time.mockReturnValue('12:00');
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(Config).toInstance(new Config({}));
    container.bind(TelegramGate).toInstance(mock<TelegramGate>());
    container.bind(PinnedStatus).toSelf();
    const status = container.get<PinnedStatus>(PinnedStatus);
    let messageId: number | null = null;
    let persisted = 0;
    let body = 'A';
    const source: PinnedStatusSource = {
      body: async () => body,
      messageId: () => messageId,
      setMessageId: (id) => {
        messageId = id;
      },
      persist: async () => {
        persisted++;
      },
    };
    status.configure(source);
    await status.update();
    expect(calls).toEqual(['sendMessage', 'pinChatMessage']);
    expect(messageId).toBe(STATUS_ID);
    expect(persisted).toBe(1);
    await status.update();
    expect(calls).toEqual(['sendMessage', 'pinChatMessage']);
    body = 'B';
    await status.update();
    expect(calls).toEqual(['sendMessage', 'pinChatMessage', 'editMessageText']);
  });
});

describe('shared chat: incoming', () => {
  it('a voice message is transcribed, shown and kept; a photo becomes a path for Claude', async () => {
    const said: string[] = [];
    const objects = new Map<string, Record<string, unknown>>();
    const chat = mock<Chat>();
    chat.say.mockImplementation(async (text) => {
      said.push(text);
      return { message_id: 0 } as TelegramMessage;
    });
    chat.download.mockImplementation(async (fileId) => `/inbox/${fileId}`);
    const voice = mock<VoiceService>();
    voice.transcribe.mockResolvedValue('привіт');
    const store = mock<StateStore>();
    store.getJson.mockImplementation(async (key) => (objects.get(key) ?? null) as never);
    store.updateJson.mockImplementation(async (key, change) => {
      const next = (change as (current: Record<string, unknown>) => Record<string, unknown>)(
        objects.get(key) ?? {}
      );
      objects.set(key, next);
      return next as never;
    });
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    const logger = createMockLogger();
    const container = createTestContainer();
    container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
    container.bind(Chat).toInstance(chat);
    container.bind(VoiceService).toInstance(voice);
    container.bind(StateStore).toInstance(store);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(IncomingAssembler).toSelf();
    const incoming = container.get<IncomingAssembler>(IncomingAssembler);
    const statuses: string[] = [];
    const prompt = await incoming.buildPrompt(
      {
        message_id: VOICE_MESSAGE_ID,
        text: 'look',
        attachments: [
          { kind: 'voice', file_id: 'v1', mime_type: 'audio/ogg' },
          { kind: 'photo', file_id: 'p1' },
        ],
      },
      async (line) => {
        statuses.push(line);
      }
    );
    expect(statuses).toEqual(['🎙 Transcribing the audio…']);
    expect(said).toEqual(['🎙 Heard: “привіт”']);
    // Where the seconds of a voice message go: one timing line per voice attachment
    const timing = logger.info.mock.calls.find(([message]) => message === 'voice-in')?.[1] as
      Record<string, unknown> | undefined;
    expect(timing).toBeDefined();
    for (const step of ['downloadMs', 'statusMs', 'transcribeMs', 'shownMs'])
      expect(typeof timing?.[step]).toBe('number');
    expect(prompt).toBe(
      'привіт\n\nlook\n\n[The owner attached an image: /inbox/p1. Open it with the Read tool.]'
    );
    expect(await incoming.voiceTranscripts()).toEqual({ [VOICE_MESSAGE_ID]: 'привіт' });
    // In the chat language
    container.get<Translator>(Translator).setLanguage('uk');
    voice.transcribe.mockResolvedValue('');
    await incoming.spokenText({
      message_id: VOICE_MESSAGE_ID + 1,
      attachments: [{ kind: 'voice', file_id: 'v2', mime_type: 'audio/ogg' }],
    });
    expect(said.at(-1)).toBe('🎙 У аудіо не знайшов мови');
  });
});
