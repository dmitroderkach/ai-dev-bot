import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { LIMIT_CONTINUATION } from '../../../../constants/limits';
import { BestEffort } from '../../../../core/BestEffort';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { ClaudeTokenIdentity } from '../../../../services/limits/ClaudeTokenIdentity';
import { LimitCancelButton } from '../../../../services/limits/LimitCancelButton';
import { LimitContinuationStore } from '../../../../services/limits/LimitContinuationStore';
import { ScheduledTaskStore } from '../../../../services/schedule/ScheduledTaskStore';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { MemoryS3 } from '../../../../test-utils/MemoryS3';
import type { IncomingMessage } from '../../../../types/chat';
import type { LimitContinuation } from '../../../../types/limits';
import type { ProgressRecord } from '../../../../types/progress';
import { scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import { bindStateStore } from '../../commands/__tests__/__mocks__/FastLaneCommands.mock';
import { FastLaneWorkerLink } from '../../commands/FastLaneWorkerLink';
import { HANDED_OVER, HandOverService } from '../../tools/HandOverService';
import { FastLaneState } from '../FastLaneState';
import { LimitGate } from '../LimitGate';

const MS_PER_SECOND = 1000;
/** Monday 2026-12-07, 10:00 UTC (11:00 in Warsaw). */
const NOW = Date.parse('2026-12-07T10:00:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const HOUR = 3600;
const TASK_ID = '20261207T100000-42';
/** The worker's continuation of a 5-hour limit: reset at 12:00 UTC (13:00 in Warsaw), continued a minute later. */
const RECORD: LimitContinuation = {
  state: 'active',
  limitType: 'five_hour',
  resetsAt: NOW_SECONDS + 2 * HOUR,
  continueAt: NOW_SECONDS + 2 * HOUR + 60,
  taskId: TASK_ID,
  steps: 4,
  createdAt: '2026-12-07T10:00:00.000Z',
  queue: [],
};
const MESSAGE: IncomingMessage = { text: 'and update the docs', date: NOW_SECONDS, message_id: 5 };
const CONTINUATION_MESSAGE: IncomingMessage = {
  text: '[Scheduled task: …]\n\n↪️ Continue the task',
  message_id: `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${TASK_ID}` as never,
};
const BUTTON_MESSAGE_ID = 77;
/** The button's callback value: the reset of the limit its line is about (`f|lc:<reset>`). */
const BUTTON_RESET = String(RECORD.resetsAt);
/** The worker's progress record now: running, in a turn (`busy`) or idle. */
const progress = (busy: boolean): ProgressRecord => ({
  worker: 'running',
  turnActive: busy,
  updatedAt: new Date(NOW).toISOString(),
});
const LIMIT_LINE =
  '⛔ Claude limit reached (5-hour), resets Mon 13:00 (in 2h00m). Write after that; the bot commands (/context, /background, /mode …) work now too.';
/** The line of a message that begins the continuation (its request goes to Claude after the reset). */
const REFUSED_LINE =
  '⛔ Claude limit reached (5-hour), resets Mon 13:00 (in 2h00m). The bot commands (/context, /background, /mode …) work now too.\n⏯ Your request goes to Claude by itself after the reset (at 13:00). Your messages until then are queued and go with it.';
const RECORD_LIMIT = { type: 'five_hour', resetsAt: RECORD.resetsAt };
const SECOND: IncomingMessage = { text: 'and the tests', date: NOW_SECONDS, message_id: 6 };
const TOKEN = 'sk-ant-oat01-the-lane-token';
const OTHER_TOKEN_HASH = 'fedcba9876543210';

/** The fast lane's own Claude under the plan limit: messages queued for the worker's continuation, or the limit line. */
describe('LimitGate', () => {
  let bucket: MemoryS3;
  let chat: MockProxy<Chat>;
  let handOver: MockProxy<HandOverService>;
  let link: MockProxy<FastLaneWorkerLink>;
  let bestEffort: MockProxy<BestEffort>;
  let state: FastLaneState;
  let gate: LimitGate;
  let i18n: Translator;
  let token: ClaudeTokenIdentity;

  function build(objects: Record<string, unknown> = {}): void {
    const container = createTestContainer();
    bucket = bindStateStore(container, objects);
    bestEffort = container.get(BestEffort) as MockProxy<BestEffort>;
    chat = mock<Chat>();
    handOver = mock<HandOverService>();
    handOver.handOverRaw.mockResolvedValue(HANDED_OVER);
    link = mock<FastLaneWorkerLink>();
    link.progress.mockResolvedValue(null);
    state = new FastLaneState();
    container.bind(Chat).toInstance(chat);
    container.bind(HandOverService).toInstance(handOver);
    container.bind(FastLaneWorkerLink).toInstance(link);
    container.bind(ScheduledTaskStore).toSelf();
    container.bind(FastLaneState).toInstance(state);
    container.bind(OwnerTimeZone).toSelf();
    container.bind(ClaudeLimitText).toSelf();
    container.bind(ClaudeTokenIdentity).toSelf();
    container.bind(LimitContinuationStore).toSelf();
    container.bind(LimitCancelButton).toSelf();
    container.bind(LimitGate).toSelf();
    gate = container.get(LimitGate);
    i18n = container.get(Translator);
    token = container.get(ClaudeTokenIdentity);
    token.set(TOKEN);
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    build({
      [LIMIT_CONTINUATION.KEY]: RECORD,
      [scheduledKey(TASK_ID)]: { id: TASK_ID },
    });
  });

  afterEach(useRealTimers);

  const record = (): LimitContinuation =>
    JSON.parse(String(bucket.read(LIMIT_CONTINUATION.KEY))) as LimitContinuation;

  it('the continuation waits: the message queued in the state bucket, only the queue line, no worker start', async () => {
    expect(await gate.handle(MESSAGE)).toBe(true);
    expect(record().queue).toEqual([MESSAGE]);
    expect(chat.say).toHaveBeenCalledTimes(1);
    expect(chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 13:01.');
    expect(handOver.handOverRaw).not.toHaveBeenCalled();
  });

  it('in Ukrainian', async () => {
    i18n.setLanguage('uk');
    await gate.handle(MESSAGE);
    expect(chat.say).toHaveBeenCalledWith('📥 У черзі: піде до Claude о 13:01.');
  });

  it('the scheduled continuation after the reset: to the worker as it came (it starts the worker)', async () => {
    vi.setSystemTime(RECORD.continueAt * MS_PER_SECOND);
    expect(await gate.handle(CONTINUATION_MESSAGE)).toBe(true);
    expect(handOver.handOverRaw).toHaveBeenCalledWith(
      CONTINUATION_MESSAGE,
      i18n.t('fastLane.limitContinuationReason')
    );
    expect(chat.say).not.toHaveBeenCalled();
  });

  describe('"✖️ Don\'t continue"', () => {
    it('the worker asleep (the common case): the scheduled task and the queue gone, the button removed, said; then a message gets the limit line', async () => {
      await gate.handle(MESSAGE);

      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(chat.editButtons).toHaveBeenCalledWith(BUTTON_MESSAGE_ID);
      expect(chat.say).toHaveBeenLastCalledWith(
        "✖️ The interrupted task won't continue by itself, and your queued message (1) is dropped; write to Claude after the reset."
      );
      expect(record()).toMatchObject({ state: 'cancelled', queue: [], taskId: TASK_ID });
      expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();

      expect(await gate.handle(MESSAGE)).toBe(true);
      expect(chat.say).toHaveBeenLastCalledWith(LIMIT_LINE);
      expect(record().queue).toEqual([]);
    });

    it('its scheduled task already sent by dev-bot (gone): cancelled all the same', async () => {
      bucket.objects.delete(scheduledKey(TASK_ID));

      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(record().state).toBe('cancelled');
      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelled'));
    });

    it('the task removal failing: best effort (the record says cancelled, a task that comes is dropped)', async () => {
      // The removal fails (reported, swallowed); the other best-effort calls (the record's read) work
      bestEffort.run.mockImplementation(async (call, action) =>
        call.operation === 'deleteObject' ? undefined : action()
      );

      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(record().state).toBe('cancelled');
      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelled'));
      // The scheduled continuation that comes anyway: dropped, not to the worker
      vi.setSystemTime(RECORD.continueAt * MS_PER_SECOND);
      expect(await gate.handle(CONTINUATION_MESSAGE)).toBe(true);
      expect(handOver.handOverRaw).not.toHaveBeenCalled();
    });

    it('pressed twice, or Telegram retries the press: one answer; the second only removes the button', async () => {
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(chat.say).toHaveBeenCalledTimes(1);
      expect(chat.editButtons).toHaveBeenCalledTimes(2);
      expect(record().state).toBe('cancelled');
    });

    it('the continuation running now (the worker busy): too late, said plainly; nothing written, the turn untouched', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'done', taskId: null } });
      link.progress.mockResolvedValue(progress(true));

      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelStarted'));
      expect(chat.editButtons).toHaveBeenCalledWith(BUTTON_MESSAGE_ID);
      expect(record().state).toBe('done');
    });

    it('the continuation completed (the worker idle or asleep): nothing to cancel', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'done', taskId: null } });
      link.progress.mockResolvedValue(progress(false));
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);
      link.progress.mockResolvedValue(null);
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);

      expect(chat.say).toHaveBeenNthCalledWith(1, i18n.t('worker.limitCancelStale'));
      expect(chat.say).toHaveBeenNthCalledWith(2, i18n.t('worker.limitCancelStale'));
    });

    it('a button of an earlier limit’s line: nothing to cancel, the current continuation kept', async () => {
      await gate.onCancelButton(BUTTON_MESSAGE_ID, String(RECORD.resetsAt - HOUR));

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelStale'));
      expect(record().state).toBe('active');
      expect(bucket.read(scheduledKey(TASK_ID))).not.toBeNull();
    });

    it('no record at all: nothing to cancel', async () => {
      build();
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);
      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelStale'));
    });

    it('in Ukrainian', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'done', taskId: null } });
      i18n.setLanguage('uk');
      link.progress.mockResolvedValue(progress(true));
      await gate.onCancelButton(BUTTON_MESSAGE_ID, BUTTON_RESET);
      expect(chat.say).toHaveBeenCalledWith(
        'ℹ️ Скасувати вже пізно: перервана задача продовжилась, і Claude зараз над нею працює (/stop зупинить її).'
      );
    });
  });

  it('a full queue: the message is not kept, the limit line says to send it again', async () => {
    build({
      [LIMIT_CONTINUATION.KEY]: {
        ...RECORD,
        queue: Array.from({ length: LIMIT_CONTINUATION.QUEUE_MAX }, () => MESSAGE),
      },
    });
    expect(await gate.handle(MESSAGE)).toBe(true);
    expect(chat.say).toHaveBeenCalledWith(
      i18n.t('worker.notDeliveredLimit', { limit: LIMIT_LINE })
    );
  });

  describe("the owner's messages the limit refuses (no worker task interrupted)", () => {
    beforeEach(() => {
      build();
      state.claudeLimit = { type: 'five_hour', resetsAt: RECORD.resetsAt };
    });

    it("no continuation, this lane's own Claude refused: the message begins one, the limit line with ✖️ once, then only the queue line", async () => {
      expect(await gate.handle(MESSAGE)).toBe(true);
      expect(await gate.handle(SECOND)).toBe(true);

      expect(chat.call).toHaveBeenCalledExactlyOnceWith('sendMessage', {
        text: REFUSED_LINE,
        reply_markup: {
          inline_keyboard: [
            [{ text: "✖️ Don't continue", callback_data: `f|lc:${RECORD.resetsAt}` }],
          ],
        },
      });
      expect(chat.say).toHaveBeenCalledExactlyOnceWith('📥 Queued: it goes to Claude at 13:01.');
      expect(record()).toMatchObject({
        state: 'active',
        queueOnly: true,
        continueAt: RECORD.resetsAt + LIMIT_CONTINUATION.SCHEDULE_MARGIN_SECONDS,
        queue: [MESSAGE, SECOND],
        tokenHash: token.current,
      });
      // Its scheduled task sends the queue after the reset, whatever the worker does meanwhile
      const task = JSON.parse(String(bucket.read(scheduledKey(String(record().taskId)))));
      expect(task).toMatchObject({
        dueAt: '2026-12-07T12:01:00Z',
        text: "↪️ Send Claude the messages queued during Claude's limit",
      });
      expect(handOver.handOverRaw).not.toHaveBeenCalled();
    });

    it('a refused turn of its own: its messages begin the continuation; one already waiting: "📥 Queued"', async () => {
      const begun = await gate.onRefusedTurn(state.claudeLimit, [MESSAGE]);
      expect(begun).toEqual({ text: REFUSED_LINE, keyboard: expect.anything() });

      const joined = await gate.onRefusedTurn(state.claudeLimit, [SECOND]);
      expect(joined).toEqual({ text: '📥 Queued: it goes to Claude at 13:01.' });
      expect(record().queue).toEqual([MESSAGE, SECOND]);
    });

    it('nothing to continue: no messages, an unknown reset, or "✖️ Don\'t continue" pressed for this limit', async () => {
      expect(await gate.onRefusedTurn(state.claudeLimit, [])).toBeNull();
      expect(await gate.onRefusedTurn({ type: 'five_hour', resetsAt: null }, [MESSAGE])).toBeNull();
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'cancelled' } });
      expect(await gate.onRefusedTurn(RECORD_LIMIT, [MESSAGE])).toBeNull();
      expect(await gate.handle(MESSAGE)).toBe(true);
      expect(chat.say).toHaveBeenCalledWith(LIMIT_LINE);
    });

    it('in Ukrainian', async () => {
      i18n.setLanguage('uk');
      await gate.handle(MESSAGE);
      expect(chat.call).toHaveBeenCalledWith(
        'sendMessage',
        expect.objectContaining({
          text: '⛔ Ліміт Claude вичерпано (5-годинний), скинеться пн 13:00 (через 2h00m). Команди бота (/context, /background, /mode …) працюють і зараз.\n⏯ Твій запит сам піде до Claude після скидання (о 13:00). Твої повідомлення до того часу стануть у чергу й підуть разом із ним.',
        })
      );
    });
  });

  describe("this lane's continuation (the owner's messages its own Claude refused)", () => {
    const OWN = { ...RECORD, steps: 0, queueOnly: true, lane: 'fast-lane', queue: [MESSAGE] };

    it('its scheduled task after the reset: claimed here, its messages to answer as if they had just come; no hand-over', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: OWN, [scheduledKey(TASK_ID)]: { id: TASK_ID } });
      vi.setSystemTime(RECORD.continueAt * MS_PER_SECOND);

      expect(await gate.handle(CONTINUATION_MESSAGE)).toEqual([MESSAGE]);

      expect(record()).toMatchObject({ state: 'done', queue: [] });
      expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
      expect(handOver.handOverRaw).not.toHaveBeenCalled();
      expect(chat.say).toHaveBeenCalledWith(i18n.plural('worker.limitResumedMessages', 1));
    });

    it('a message after the reset before the task: the queue first, then the message, answered here', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: OWN, [scheduledKey(TASK_ID)]: { id: TASK_ID } });
      vi.setSystemTime((RECORD.resetsAt + 1) * MS_PER_SECOND);

      expect(await gate.handle(SECOND)).toEqual([MESSAGE, SECOND]);

      expect(record().state).toBe('done');
      expect(handOver.handOverRaw).not.toHaveBeenCalled();
    });

    it('while the limit lasts a message joins its queue ("📥"); a refusal begins it as this lane\'s', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: OWN });
      expect(await gate.handle(SECOND)).toBe(true);
      expect(record()).toMatchObject({ lane: 'fast-lane', queue: [MESSAGE, SECOND] });

      build();
      await gate.onRefusedTurn(RECORD_LIMIT, [MESSAGE]);
      expect(record()).toMatchObject({ lane: 'fast-lane', queueOnly: true, queue: [MESSAGE] });
    });

    it('cancelled meanwhile: the scheduled task is dropped, nothing answered', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...OWN, state: 'cancelled', queue: [] } });
      vi.setSystemTime(RECORD.continueAt * MS_PER_SECOND);

      expect(await gate.handle(CONTINUATION_MESSAGE)).toBe(true);
      expect(chat.say).not.toHaveBeenCalled();
    });
  });

  describe('a continuation whose limit is over before its task came', () => {
    it('the reset passed: the message joins, the continuation goes to the worker now (as its task would)', async () => {
      vi.setSystemTime((RECORD.resetsAt + 1) * MS_PER_SECOND);

      expect(await gate.handle(MESSAGE)).toBe(true);

      expect(record().queue).toEqual([MESSAGE]);
      expect(handOver.handOverRaw).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message_id: CONTINUATION_MESSAGE.message_id }),
        i18n.t('fastLane.limitContinuationReason')
      );
      expect(chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 13:00.');
    });

    it("another Claude token's limit (the owner replaced the token): the same, at once", async () => {
      build({
        [LIMIT_CONTINUATION.KEY]: { ...RECORD, tokenHash: OTHER_TOKEN_HASH },
        [scheduledKey(TASK_ID)]: { id: TASK_ID },
      });

      expect(await gate.handle(MESSAGE)).toBe(true);

      expect(handOver.handOverRaw).toHaveBeenCalledTimes(1);
      expect(record()).toMatchObject({ state: 'active', queue: [MESSAGE] });
    });

    it('the same token, or a record without a hash: the limit lasts, the message only queued', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, tokenHash: token.current } });
      expect(await gate.handle(MESSAGE)).toBe(true);
      // The beforeEach record has no hash
      build({ [LIMIT_CONTINUATION.KEY]: RECORD });
      expect(await gate.handle(MESSAGE)).toBe(true);
      expect(handOver.handOverRaw).not.toHaveBeenCalled();
      expect(chat.say).toHaveBeenCalledWith('📥 Queued: it goes to Claude at 13:01.');
    });

    it('a continuation with no task yet (the worker runs it in-process): an id recorded for the hand-over', async () => {
      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, taskId: null } });
      vi.setSystemTime((RECORD.resetsAt + 1) * MS_PER_SECOND);

      await gate.handle(MESSAGE);

      const taskId = record().taskId;
      expect(taskId).toBeTruthy();
      expect(handOver.handOverRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          message_id: `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${taskId}`,
        }),
        expect.any(String)
      );
    });
  });

  it('no limit known, or it is over: the message goes to the lane’s Claude', async () => {
    build();
    expect(await gate.handle(MESSAGE)).toBe(false);
    state.claudeLimit = { type: 'five_hour', resetsAt: NOW_SECONDS - 1 };
    expect(await gate.handle(MESSAGE)).toBe(false);
    build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'done' } });
    expect(await gate.handle(MESSAGE)).toBe(false);
    expect(chat.say).not.toHaveBeenCalled();
  });
});
