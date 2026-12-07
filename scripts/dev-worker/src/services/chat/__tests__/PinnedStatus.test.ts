import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TelegramClient } from '../../../clients/telegram/TelegramClient';
import { BestEffort } from '../../../core/BestEffort';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { TelegramGate } from '../../../core/TelegramGate';
import { HttpError } from '../../../errors/HttpError';
import { NetworkError } from '../../../errors/NetworkError';
import { TelegramApiError } from '../../../errors/TelegramApiError';
import { TimeoutError } from '../../../errors/TimeoutError';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import type { TelegramMessage } from '../../../types/telegram';
import { OwnerTimeZone } from '../OwnerTimeZone';
import { PinnedStatus, type PinnedStatusSource } from '../PinnedStatus';

const STATUS_ID = 41;
const NEW_STATUS_ID = 42;
const DEBOUNCE_MS = 100;
const PAUSE_MS = 120_000;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;

/** An edit Telegram refused with `description` (a 400). */
const refused = (description: string) =>
  new TelegramApiError(
    `Telegram editMessageText: 400 Bad Request: ${description}`,
    'editMessageText',
    1,
    new HttpError('HTTP 400', BAD_REQUEST, '', 1)
  );
/** Edits that failed for good while Telegram was unavailable. */
const transient = {
  '5xx': () =>
    new TelegramApiError(
      'Telegram editMessageText: HTTP 502',
      'editMessageText',
      ATTEMPTS,
      new HttpError('HTTP 502', BAD_GATEWAY, '', ATTEMPTS)
    ),
  timeout: () =>
    new TelegramApiError(
      'Telegram editMessageText: no answer',
      'editMessageText',
      ATTEMPTS,
      new TimeoutError('no answer', TIMEOUT_MS, ATTEMPTS)
    ),
  network: () =>
    new TelegramApiError(
      'Telegram editMessageText: network error',
      'editMessageText',
      ATTEMPTS,
      new NetworkError('connect ETIMEDOUT', ATTEMPTS)
    ),
};

describe('PinnedStatus', () => {
  let telegram: MockProxy<TelegramClient>;
  let failures: MockProxy<FailureReporter>;
  let gate: TelegramGate;
  let status: PinnedStatus;
  let messageId: number | null;
  let body: string;
  let source: PinnedStatusSource;

  beforeEach(() => {
    vi.useFakeTimers();
    telegram = mock<TelegramClient>();
    telegram.edit.mockResolvedValue(true);
    telegram.send.mockResolvedValue(mock<TelegramMessage>({ message_id: NEW_STATUS_ID }));
    failures = mock<FailureReporter>();
    const zone = mock<OwnerTimeZone>();
    zone.time.mockReturnValue('12:00');
    const container = createTestContainer();
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    container.bind(Clock).toSelf();
    container.bind(TelegramGate).toSelf();
    container.bind(Config).toInstance(new Config({ STATUS_DEBOUNCE_MS: String(DEBOUNCE_MS) }));
    container.bind(PinnedStatus).toSelf();
    gate = container.get(TelegramGate);
    status = container.get(PinnedStatus);
    messageId = STATUS_ID;
    body = 'A';
    source = {
      body: async () => body,
      messageId: () => messageId,
      setMessageId: (id) => {
        messageId = id;
      },
      persist: vi.fn(async () => undefined),
    };
    status.configure(source);
  });

  afterEach(useRealTimers);

  const editedTexts = (): string[] => telegram.edit.mock.calls.map(([, text]) => text);

  it('edits the pinned message in place, as a redraw', async () => {
    await status.update();
    expect(telegram.edit).toHaveBeenCalledWith(STATUS_ID, expect.stringMatching(/^A\n\n/), {
      redraw: true,
    });
    expect(telegram.send).not.toHaveBeenCalled();
  });

  it.each(['message to edit not found', "message can't be edited"])(
    'a message that is %s: a new status is sent and pinned instead',
    async (description) => {
      telegram.edit.mockRejectedValueOnce(refused(description));
      await status.update();
      expect(telegram.send).toHaveBeenCalledTimes(1);
      expect(telegram.pin).toHaveBeenCalledWith(NEW_STATUS_ID);
      expect(messageId).toBe(NEW_STATUS_ID);
      expect(source.persist).toHaveBeenCalled();
      expect(failures.bestEffortFailed).not.toHaveBeenCalled();
    }
  );

  it.each(Object.keys(transient) as (keyof typeof transient)[])(
    'a %s: the message stays (no second pinned status), the next update edits it',
    async (kind) => {
      telegram.edit.mockRejectedValueOnce(transient[kind]());
      await status.update();
      expect(telegram.send).not.toHaveBeenCalled();
      expect(telegram.pin).not.toHaveBeenCalled();
      expect(messageId).toBe(STATUS_ID);
      expect(failures.bestEffortFailed).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'pinned status' })
      );

      await status.update();
      expect(telegram.edit).toHaveBeenCalledTimes(2);
      expect(telegram.edit.mock.calls[1][0]).toBe(STATUS_ID);
    }
  );

  it('a redraw Telegram skipped (flood control): no new message, one update after the pause shows the newest', async () => {
    // Telegram answers the edit 429: the client pauses every call and skips the redraw
    telegram.edit.mockImplementationOnce(async () => {
      gate.pause(PAUSE_MS);
      return false;
    });
    await status.update();
    expect(telegram.edit).toHaveBeenCalledTimes(1);

    body = 'B';
    await status.update();
    body = 'C';
    await status.update();
    expect(telegram.edit).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PAUSE_MS + DEBOUNCE_MS);

    expect(editedTexts()).toHaveLength(2);
    expect(editedTexts()[1]).toMatch(/^C\n\n/);
    expect(telegram.send).not.toHaveBeenCalled();
  });

  it('/status (fresh) and the stop (sleeping) are not redraws: they go despite the pause', async () => {
    gate.pause(PAUSE_MS);
    await status.update({ sleeping: true });
    expect(telegram.edit).toHaveBeenCalledWith(STATUS_ID, expect.any(String), { redraw: false });

    await status.update({ fresh: true });
    expect(telegram.unpin).toHaveBeenCalledWith(STATUS_ID);
    expect(telegram.send).toHaveBeenCalledTimes(1);
    expect(messageId).toBe(NEW_STATUS_ID);
  });
});
