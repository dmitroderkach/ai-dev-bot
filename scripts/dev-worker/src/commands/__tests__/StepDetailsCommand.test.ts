import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../clients/aws/StateStore';
import { STEPS_PAGE, TURN_STEPS } from '../../constants/turnSteps';
import { BestEffort } from '../../core/BestEffort';
import { FailureReporter } from '../../core/FailureReporter';
import { HttpError } from '../../errors/HttpError';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/chat/Chat';
import { OwnerTimeZone } from '../../services/chat/OwnerTimeZone';
import { StepDetailsMessage } from '../../services/chat/StepDetailsMessage';
import { createTestContainer } from '../../test-utils';
import type { TurnStepsRecord } from '../../types/turnSteps';
import { StepDetailsCommand } from '../StepDetailsCommand';

const NOW = new Date('2026-12-28T12:00:00Z');
const HOUR_MS = 3_600_000;
const TURN_ID = '0b9f3c1e-1111-4222-8333-444455556666';
const KEY = `inbox/turn-steps/${TURN_ID}.json`;
const MESSAGE_ID = 77;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const STATUS = '✅ Done in 5 s, steps: 1';
/** The buttons of an ended turn's message: the fast lane's, whichever lane answers. */
const HIDE = {
  inline_keyboard: [[{ text: '✖️ Hide', callback_data: `f|steps:${TURN_ID}:hide` }]],
};
const DETAILS = {
  inline_keyboard: [[{ text: '🔍 Details', callback_data: `f|steps:${TURN_ID}:new` }]],
};

const record = (more: Partial<TurnStepsRecord> = {}): TurnStepsRecord => ({
  version: 1,
  turnId: TURN_ID,
  started: NOW.getTime() - HOUR_MS,
  updatedAt: NOW.getTime() - 5_000,
  finished: true,
  statusLine: STATUS,
  steps: [
    {
      n: 1,
      name: 'Bash',
      input: { command: 'ls' },
      startedAt: 0,
      ms: 1_000,
      status: 'ok',
      output: 'a.ts',
    },
  ],
  ...more,
});
const telegramFails = (status: number, why = ''): TelegramApiError =>
  new TelegramApiError(
    `HTTP ${status} ${why}`,
    'editMessageText',
    1,
    new HttpError('', status, '', 1)
  );

/** "🔍 Details", its pages and "✖️ Hide" under an ended turn: its message edited from the record in the bucket. */
describe('StepDetailsCommand', () => {
  let store: MockProxy<StateStore>;
  let chat: MockProxy<Chat>;
  let failures: MockProxy<FailureReporter>;
  let i18n: Translator;
  let command: StepDetailsCommand;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const container = createTestContainer();
    store = mock<StateStore>();
    chat = mock<Chat>();
    failures = mock<FailureReporter>();
    container.bind(StateStore).toInstance(store);
    container.bind(Chat).toInstance(chat);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    container.bind(OwnerTimeZone).toSelf();
    container.get<OwnerTimeZone>(OwnerTimeZone).set('Europe/Warsaw');
    container.bind(StepDetailsMessage).toSelf();
    container.bind(StepDetailsCommand).toSelf();
    chat.editRich.mockResolvedValue(true);
    i18n = container.get(Translator);
    command = container.get(StepDetailsCommand);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const stored = (value: unknown): void => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    store.getObject.mockResolvedValue({ text });
  };
  /** The first two paragraphs of the message: the status line and the header. */
  const linesOf = (call: number): string[] =>
    (chat.editRich.mock.calls[call][1] as { text: string }[]).slice(0, 2).map(({ text }) => text);

  it('"🔍 Details": in the message itself, under the final status; the times in the owner zone', async () => {
    stored(record());
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.OPEN);
    expect(store.getObject).toHaveBeenCalledWith(KEY, { accessDeniedIsMissing: true });
    expect(chat.editRich).toHaveBeenCalledExactlyOnceWith(
      MESSAGE_ID,
      expect.any(Array),
      HIDE,
      expect.anything()
    );
    expect(linesOf(0)).toEqual([STATUS, '🔍 Turn of 12:00 · step 1 of 1']);
    expect(chat.say).not.toHaveBeenCalled();
  });

  it('"✖️ Hide": the plain final status again, with "🔍 Details"', async () => {
    stored(record());
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.HIDE);
    expect(chat.edit).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID, STATUS, { replyMarkup: DETAILS });
    expect(chat.editRich).not.toHaveBeenCalled();
  });

  it('a record without the final status: a plain line of the turn; one of another day has its date', async () => {
    stored(
      record({ statusLine: undefined, finished: false, started: NOW.getTime() - 24 * HOUR_MS })
    );
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.OPEN);
    expect(linesOf(0)).toEqual([
      '🔍 Turn of 27 Dec 13:00 · steps: 1',
      '🔍 Turn of 27 Dec 13:00 · step 1 of 1',
    ]);
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.HIDE);
    expect(chat.edit).toHaveBeenCalledExactlyOnceWith(
      MESSAGE_ID,
      '🔍 Turn of 27 Dec 13:00 · steps: 1',
      { replyMarkup: DETAILS }
    );
  });

  it('"✖️ Hide" without a record any more: hidden all the same, the message says why', async () => {
    store.getObject.mockResolvedValue(null);
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.HIDE);
    expect(chat.edit).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID, i18n.t('steps.gone'));
    expect(chat.say).not.toHaveBeenCalled();
  });

  it('no record any more: said in one silent line', async () => {
    store.getObject.mockResolvedValue(null);
    await command.onButton(MESSAGE_ID, TURN_ID, 'new');
    expect(chat.say).toHaveBeenCalledExactlyOnceWith(i18n.t('steps.gone'), { silent: true });
  });

  it('an id that is none never reaches the bucket', async () => {
    for (const id of ['../../state/meta', 'A'.repeat(36), '', `${TURN_ID}/x`])
      await command.onButton(MESSAGE_ID, id, 'new');
    expect(store.getObject).not.toHaveBeenCalled();
    expect(chat.say).toHaveBeenCalledTimes(4);
  });

  it.each(['{"version":1,"steps":[', '{"version":9,"turn":{}}', 'null', '{"steps":[]}'])(
    'a record it cannot read (%s): said, no crash',
    async (text) => {
      stored(text);
      await command.onButton(MESSAGE_ID, TURN_ID, 'new');
      expect(chat.say).toHaveBeenCalledExactlyOnceWith(i18n.t('steps.unreadable'), {
        silent: true,
      });
    }
  );

  it('the bucket fails: counted, the owner asked to press again', async () => {
    store.getObject.mockRejectedValue(new Error('S3 down'));
    await command.onButton(MESSAGE_ID, TURN_ID, 'new');
    expect(failures.bestEffortFailed).toHaveBeenCalledTimes(1);
    expect(chat.say).toHaveBeenCalledExactlyOnceWith(i18n.t('steps.readFailed'), { silent: true });
  });

  it('Telegram refuses the rich message: the whole turn as a silent document, the plain line back', async () => {
    stored(record());
    chat.editRich.mockRejectedValue(telegramFails(BAD_REQUEST));
    await command.onButton(MESSAGE_ID, TURN_ID, '0');
    expect(chat.sendTextDocument).toHaveBeenCalledExactlyOnceWith(
      STEPS_PAGE.DOCUMENT_NAME,
      expect.stringContaining('1. Bash: ls'),
      '🔍 Turn of 12:00 · steps: 1',
      { silent: true, replyTo: MESSAGE_ID }
    );
    expect(chat.edit).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID, STATUS, { replyMarkup: DETAILS });
  });

  it('the message is gone (a turn the plan limit refused): nothing more is sent', async () => {
    stored(record());
    chat.editRich.mockRejectedValue(telegramFails(BAD_REQUEST, 'message to edit not found'));
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.OPEN);
    expect(chat.sendTextDocument).not.toHaveBeenCalled();
    expect(chat.edit).not.toHaveBeenCalled();
    expect(failures.bestEffortFailed).not.toHaveBeenCalled();
  });

  it('Telegram unavailable: no document either, counted', async () => {
    stored(record());
    chat.editRich.mockRejectedValue(telegramFails(BAD_GATEWAY));
    await command.onButton(MESSAGE_ID, TURN_ID, TURN_STEPS.OPEN);
    expect(chat.sendTextDocument).not.toHaveBeenCalled();
    expect(failures.bestEffortFailed).toHaveBeenCalledTimes(1);
  });
});
