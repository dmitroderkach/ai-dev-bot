import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { LIMIT_CONTINUATION } from '../../../../constants/limits';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { LimitContinuationStore } from '../../../../services/limits/LimitContinuationStore';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { MemoryS3 } from '../../../../test-utils/MemoryS3';
import type { IncomingMessage } from '../../../../types/chat';
import type { LimitContinuation } from '../../../../types/limits';
import { scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import { bindStateStore } from '../../commands/__tests__/__mocks__/FastLaneCommands.mock';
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
  mode: 'scheduled',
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
const LIMIT_LINE =
  '⛔ Claude limit reached (5-hour), resets Mon 13:00 (in 2h00m). Write after that; the bot commands (/context, /background, /mode …) work now too.';

/** The fast lane's own Claude under the plan limit: messages queued for the worker's continuation, or the limit line. */
describe('LimitGate', () => {
  let bucket: MemoryS3;
  let chat: MockProxy<Chat>;
  let handOver: MockProxy<HandOverService>;
  let state: FastLaneState;
  let gate: LimitGate;
  let i18n: Translator;

  function build(objects: Record<string, unknown> = {}): void {
    const container = createTestContainer();
    bucket = bindStateStore(container, objects);
    chat = mock<Chat>();
    handOver = mock<HandOverService>();
    handOver.handOverRaw.mockResolvedValue(HANDED_OVER);
    state = new FastLaneState();
    container.bind(Chat).toInstance(chat);
    container.bind(HandOverService).toInstance(handOver);
    container.bind(FastLaneState).toInstance(state);
    container.bind(OwnerTimeZone).toSelf();
    container.bind(ClaudeLimitText).toSelf();
    container.bind(LimitContinuationStore).toSelf();
    container.bind(LimitGate).toSelf();
    gate = container.get(LimitGate);
    i18n = container.get(Translator);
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

  it('"✖️ Don\'t continue": the scheduled task and the queue gone, said; then a message gets the limit line', async () => {
    await gate.handle(MESSAGE);

    await gate.onCancelButton(BUTTON_MESSAGE_ID);

    expect(chat.editButtons).toHaveBeenCalledWith(BUTTON_MESSAGE_ID);
    expect(chat.say).toHaveBeenLastCalledWith(
      "✖️ The interrupted task won't continue by itself, and your queued message (1) is dropped; write to Claude after the reset."
    );
    expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();

    expect(await gate.handle(MESSAGE)).toBe(true);
    expect(chat.say).toHaveBeenLastCalledWith(LIMIT_LINE);
    expect(record().queue).toEqual([]);
  });

  it('"✖️ Don\'t continue" again, or after it ran: nothing to cancel', async () => {
    await gate.onCancelButton(BUTTON_MESSAGE_ID);
    await gate.onCancelButton(BUTTON_MESSAGE_ID);
    expect(chat.say).toHaveBeenLastCalledWith(i18n.t('worker.limitCancelStale'));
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

  it("no continuation, but this lane's own Claude was refused: the limit line, no turn", async () => {
    build();
    state.claudeLimit = { type: 'five_hour', resetsAt: RECORD.resetsAt };
    expect(await gate.handle(MESSAGE)).toBe(true);
    expect(chat.say).toHaveBeenCalledWith(LIMIT_LINE);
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
