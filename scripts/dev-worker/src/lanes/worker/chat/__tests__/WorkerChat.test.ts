import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TelegramClient } from '../../../../clients/telegram/TelegramClient';
import { createTestContainer } from '../../../../test-utils';
import { IsolationRunner } from '../../isolation/IsolationRunner';
import { WorkerChat } from '../WorkerChat';
import type { WorkerPaths } from '../../session/WorkerPaths';
import { bindWorkerPaths } from '../../__tests__/__mocks__/WorkerPaths.mock';

const OLDER = 'older.txt';
const NEWER = 'newer.txt';
const LINK = 'link.txt';
const CONTENT = Buffer.from('content read as Claude');
const OLDER_TIME_S = 1_000;
const NEWER_TIME_S = 2_000;
const FAILURE = 'Telegram down';

/** The owner's chat as the worker uses it: Claude's outbox flushed after an answer, files read with Claude's rights. */
describe('WorkerChat', () => {
  let chat: WorkerChat;
  let telegram: MockProxy<TelegramClient>;
  let isolation: MockProxy<IsolationRunner>;
  let paths: WorkerPaths;

  beforeEach(() => {
    const container = createTestContainer();
    paths = bindWorkerPaths(container);
    telegram = mock<TelegramClient>();
    isolation = mock<IsolationRunner>();
    isolation.claudeRead.mockResolvedValue(CONTENT);
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(IsolationRunner).toInstance(isolation);
    container.bind(WorkerChat).toSelf();
    chat = container.get(WorkerChat);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A file in the outbox with its modification time. */
  function outboxFile(name: string, seconds: number): string {
    mkdirSync(paths.outboxDir, { recursive: true });
    const path = join(paths.outboxDir, name);
    writeFileSync(path, name);
    utimesSync(path, seconds, seconds);
    return path;
  }

  it('no outbox: nothing sent', async () => {
    await chat.flushOutbox();
    expect(telegram.sendFile).not.toHaveBeenCalled();
  });

  it('the files go out oldest first, read as Claude, and are moved to sent/', async () => {
    outboxFile(NEWER, NEWER_TIME_S);
    outboxFile(OLDER, OLDER_TIME_S);

    await chat.flushOutbox();

    expect(telegram.sendFile.mock.calls.map(([file]) => file.name)).toEqual([OLDER, NEWER]);
    expect(telegram.sendFile).toHaveBeenCalledWith({ name: OLDER, content: CONTENT });
    expect(isolation.claudeRead).toHaveBeenCalledWith(join(paths.outboxDir, OLDER));
    expect(existsSync(join(paths.outboxDir, OLDER))).toBe(false);
    // In any order: the time prefixes of the two moves may differ by a millisecond
    const sent = readdirSync(paths.outboxSentDir);
    expect(sent).toHaveLength(2);
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`-${NEWER}$`)),
        expect.stringMatching(new RegExp(`-${OLDER}$`)),
      ])
    );
  });

  it('a symlink in the outbox is never followed', async () => {
    const target = outboxFile(OLDER, OLDER_TIME_S);
    symlinkSync(target, join(paths.outboxDir, LINK));

    await chat.flushOutbox();

    expect(telegram.sendFile).toHaveBeenCalledTimes(1);
    expect(lstatSync(join(paths.outboxDir, LINK)).isSymbolicLink()).toBe(true);
  });

  it('a failed upload is said in the chat and the file still moves on (not sent again and again)', async () => {
    outboxFile(OLDER, OLDER_TIME_S);
    telegram.sendFile.mockRejectedValue(new Error(FAILURE));

    await chat.flushOutbox();

    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining(FAILURE), {
      silent: false,
    });
    expect(existsSync(join(paths.outboxDir, OLDER))).toBe(false);
  });

  it('a send that throws is logged and the file still moves on', async () => {
    outboxFile(OLDER, OLDER_TIME_S);
    vi.spyOn(chat, 'sendFile').mockRejectedValue(new Error(FAILURE));

    await chat.flushOutbox();

    expect(readdirSync(paths.outboxSentDir)).toHaveLength(1);
  });
});
